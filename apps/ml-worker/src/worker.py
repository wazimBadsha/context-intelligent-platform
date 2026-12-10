from __future__ import annotations

import argparse
import json
import os
from datetime import datetime, timezone

from db import tenant_transaction
from memory.temporal_memory import materialize_temporal_memory
from strategies.policy_engine import generate_tenant_recommendations


def run_tenant(tenant_id: str, reference_time: datetime | None = None) -> dict[str, int]:
    memories = materialize_temporal_memory(tenant_id, reference_time)
    with tenant_transaction(tenant_id) as connection:
        recommendations = generate_tenant_recommendations(connection, tenant_id, reference_time)
    return {"memory_items_upserted": memories, **recommendations}


def main() -> None:
    parser = argparse.ArgumentParser(description="Run the tenant-scoped Context Intelligence Phase 2 worker.")
    parser.add_argument("--tenant-ids", default=os.environ.get("PHASE2_TENANT_IDS", ""))
    parser.add_argument("--as-of", default=os.environ.get("PHASE2_AS_OF", ""))
    args = parser.parse_args()
    tenant_ids = [value.strip() for value in args.tenant_ids.split(",") if value.strip()]
    if not tenant_ids:
        raise SystemExit("--tenant-ids or PHASE2_TENANT_IDS is required.")
    reference = datetime.fromisoformat(args.as_of.replace("Z", "+00:00")) if args.as_of else datetime.now(timezone.utc)
    result = {tenant_id: run_tenant(tenant_id, reference) for tenant_id in tenant_ids}
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
