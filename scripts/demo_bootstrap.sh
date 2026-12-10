#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

command -v docker >/dev/null || { echo "Docker is required." >&2; exit 1; }
command -v node >/dev/null || { echo "Node.js 22+ is required." >&2; exit 1; }
command -v npm >/dev/null || { echo "npm is required." >&2; exit 1; }
command -v python3 >/dev/null || { echo "Python 3 is required." >&2; exit 1; }
node -e 'const major = Number(process.versions.node.split(".")[0]); if (major < 22) process.exit(1)' || {
  echo "Node.js 22 or later is required." >&2; exit 1;
}

if [[ ! -f .env ]]; then cp .env.example .env; fi
python3 - <<'PY'
from pathlib import Path
import secrets

path = Path(".env")
content = path.read_text(encoding="utf-8")
values = {}
for line in content.splitlines():
    if "=" in line and not line.lstrip().startswith("#"):
        key, value = line.split("=", 1)
        values[key] = value
for key in ("POSTGRES_ADMIN_PASSWORD", "APP_USER_PASSWORD", "JWT_SECRET"):
    if not values.get(key) or values[key].startswith("replace-with"):
        values[key] = secrets.token_hex(32)
lines = []
seen = set()
for line in content.splitlines():
    if "=" in line and not line.lstrip().startswith("#"):
        key = line.split("=", 1)[0]
        if key in values:
            lines.append(f"{key}={values[key]}")
            seen.add(key)
        else:
            lines.append(line)
    else:
        lines.append(line)
for key, value in values.items():
    if key not in seen:
        lines.append(f"{key}={value}")
path.write_text("\n".join(lines) + "\n", encoding="utf-8")
PY

set -a
# shellcheck disable=SC1091
source .env
set +a

export APP_DATABASE_URL="postgresql://app_user:${APP_USER_PASSWORD}@127.0.0.1:${POSTGRES_PORT:-5432}/${POSTGRES_DB:-context_intelligence}"
export ADMIN_DATABASE_URL="postgresql://${POSTGRES_ADMIN_USER:-postgres}:${POSTGRES_ADMIN_PASSWORD}@127.0.0.1:${POSTGRES_PORT:-5432}/${POSTGRES_DB:-context_intelligence}"
export S3_ENDPOINT="http://127.0.0.1:${LOCALSTACK_PORT:-4566}"
export AWS_ACCESS_KEY_ID="${AWS_ACCESS_KEY_ID:-test}"
export AWS_SECRET_ACCESS_KEY="${AWS_SECRET_ACCESS_KEY:-test}"
export AWS_REGION="${AWS_REGION:-ap-south-1}"
export S3_BUCKET="${S3_BUCKET:-context-intelligence-raw}"
export DEMO_MODE=true
export API_BASE_URL="http://127.0.0.1:3000"
export DEMO_TENANT_A_ID="${DEMO_TENANT_A_ID:-20000000-0000-4000-8000-000000000001}"
export DEMO_TENANT_B_ID="${DEMO_TENANT_B_ID:-20000000-0000-4000-8000-000000000002}"
export DEMO_ACTOR_ID="${DEMO_ACTOR_ID:-demo-owner}"

docker compose up -d postgres redis localstack
for attempt in $(seq 1 90); do
  if docker compose exec -T postgres pg_isready -U "${POSTGRES_ADMIN_USER:-postgres}" -d "${POSTGRES_DB:-context_intelligence}" >/dev/null 2>&1; then
    break
  fi
  if [[ "$attempt" -eq 90 ]]; then
    docker compose logs postgres
    echo "PostgreSQL did not become ready." >&2
    exit 1
  fi
  sleep 2
done

if [[ -z "$(psql "$ADMIN_DATABASE_URL" -Atqc "SELECT to_regclass('public.tenants')")" ]]; then
  psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/001_initial_schema.sql
  psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/002_rls_policies.sql
  psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/003_phase1_governance.sql
fi
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/004_phase2_intelligence.sql
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/005_phase3_action_gateway.sql
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 <<SQL
ALTER ROLE app_user WITH LOGIN PASSWORD '${APP_USER_PASSWORD}';
INSERT INTO tenants (id, name, vertical) VALUES
  ('${DEMO_TENANT_A_ID}', 'Synthetic Store A', 'ecommerce'),
  ('${DEMO_TENANT_B_ID}', 'Synthetic Store B', 'ecommerce')
ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, vertical = EXCLUDED.vertical;
SQL

for attempt in $(seq 1 60); do
  if curl -fsS "${S3_ENDPOINT}/_localstack/health" >/dev/null 2>&1; then break; fi
  sleep 2
done

if [[ ! -d apps/ml-worker/.venv ]]; then python3 -m venv apps/ml-worker/.venv; fi
# shellcheck disable=SC1091
source apps/ml-worker/.venv/bin/activate
python -m pip install --upgrade pip
python -m pip install -r apps/ml-worker/requirements.txt

python db/seeds/synthetic_ecommerce_seed.py \
  --tenant-ids "${DEMO_TENANT_A_ID},${DEMO_TENANT_B_ID}" --customers-per-tenant 100
python apps/ml-worker/src/worker.py \
  --tenant-ids "${DEMO_TENANT_A_ID},${DEMO_TENANT_B_ID}"
python scripts/phase4_e2e_seed.py
deactivate

if [[ ! -d node_modules ]]; then npm install --no-audit --no-fund; fi
if [[ ! -d apps/web/node_modules ]]; then (cd apps/web && npm install --no-audit --no-fund); fi

mkdir -p .local
if [[ -f .local/api.pid ]] && kill -0 "$(cat .local/api.pid)" 2>/dev/null; then
  kill "$(cat .local/api.pid)" || true
fi
npm run build
nohup env \
  APP_DATABASE_URL="$APP_DATABASE_URL" JWT_SECRET="$JWT_SECRET" \
  S3_ENDPOINT="$S3_ENDPOINT" S3_BUCKET="$S3_BUCKET" AWS_REGION="$AWS_REGION" \
  AWS_ACCESS_KEY_ID="$AWS_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$AWS_SECRET_ACCESS_KEY" \
  PORT=3000 npm run start > .local/api.log 2>&1 &
echo $! > .local/api.pid

for attempt in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:3000/healthz >/dev/null 2>&1; then break; fi
  if [[ "$attempt" -eq 60 ]]; then cat .local/api.log; echo "API did not become ready." >&2; exit 1; fi
  sleep 2
done

if [[ -f .local/web.pid ]] && kill -0 "$(cat .local/web.pid)" 2>/dev/null; then
  kill "$(cat .local/web.pid)" || true
fi
(
  cd apps/web
  DEMO_MODE=true JWT_SECRET="$JWT_SECRET" \
    DEMO_TENANT_A_ID="$DEMO_TENANT_A_ID" DEMO_TENANT_B_ID="$DEMO_TENANT_B_ID" \
    DEMO_ACTOR_ID="$DEMO_ACTOR_ID" API_BASE_URL="http://127.0.0.1:3000" npm run build
  nohup env DEMO_MODE=true JWT_SECRET="$JWT_SECRET" \
    DEMO_TENANT_A_ID="$DEMO_TENANT_A_ID" DEMO_TENANT_B_ID="$DEMO_TENANT_B_ID" \
    DEMO_ACTOR_ID="$DEMO_ACTOR_ID" API_BASE_URL="http://127.0.0.1:3000" \
    npm run start > ../../.local/web.log 2>&1 &
  echo $! > ../../.local/web.pid
)

for attempt in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:3001/overview >/dev/null 2>&1; then break; fi
  if [[ "$attempt" -eq 60 ]]; then cat .local/web.log; echo "Web workspace did not become ready." >&2; exit 1; fi
  sleep 2
done

echo
echo "Context Intelligence demo is ready:"
echo "  Web:       http://localhost:3001/overview"
echo "  API:       http://localhost:3000/healthz"
echo "  Tenant A:  ${DEMO_TENANT_A_ID}"
echo "  Tenant B:  ${DEMO_TENANT_B_ID}"
echo "  Demo data: synthetic only"
echo
echo 'Stop with: kill "$(cat .local/web.pid)" "$(cat .local/api.pid)"; docker compose down'
