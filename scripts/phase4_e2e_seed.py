from __future__ import annotations

import json
import os
from typing import Any

import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

TENANT_IDS = [
    value.strip()
    for value in os.environ.get(
        "PHASE2_TENANT_IDS",
        "20000000-0000-4000-8000-000000000001,20000000-0000-4000-8000-000000000002",
    ).split(",")
    if value.strip()
]


def ensure_recommendation(
    connection: psycopg.Connection[Any],
    tenant_id: str,
    customer_id: Any,
    event_id: Any,
    occurred_at: Any,
    sequence: int,
) -> str:
    title = f"Phase 4 E2E demo follow-up {sequence}"
    existing = connection.execute(
        "SELECT id FROM recommendations WHERE tenant_id = %s AND title = %s LIMIT 1",
        (tenant_id, title),
    ).fetchone()
    if existing:
        return str(existing["id"])

    observed = [{
        "event_id": str(event_id),
        "fact": "A synthetic customer order was recorded.",
        "occurred_at": occurred_at.isoformat(),
    }]
    inferred = [{
        "hypothesis": "A follow-up may be useful after reviewing this order.",
        "metric_name": "recent_order_count",
        "metric_value": 1,
        "confidence": 0.72,
    }]
    gaps = ["Other sales channels may not be connected."]
    refs = [{"event_id": str(event_id), "reason": "Synthetic order history provides context."}]
    action = {
        "channel": "email",
        "recipient": "[CUSTOMER_1]",
        "subject": "A quick follow-up",
        "draft_message": "Thank you for your recent order. Please let us know if we can help.",
    }
    row = connection.execute(
        """
        INSERT INTO recommendations
          (tenant_id, customer_id, action_type, strategy_used, priority_score, confidence,
           title, explanation, observed_facts, inferred_signals, unknown_gaps,
           uncertainty_notes, evidence_refs, suggested_action, is_holdout, status, expires_at)
        VALUES (%s, %s, 'winback_followup', 'rules_and_stats_v1', %s, 0.72,
           %s, 'A recent synthetic order is available for review.',
           %s, %s, %s,
           'A follow-up is a suggestion, not a verified customer need.',
           %s, %s, FALSE, 'PENDING_REVIEW', NOW() + INTERVAL '2 days')
        RETURNING id
        """,
        (
            tenant_id, customer_id, 1.0 - (sequence / 1000.0), title,
            Jsonb(observed), Jsonb(inferred), Jsonb(gaps), Jsonb(refs), Jsonb(action),
        ),
    ).fetchone()
    if not row:
        raise RuntimeError("Phase 4 recommendation fixture insert returned no row.")
    return str(row["id"])


def seed_tenant(connection: psycopg.Connection[Any], tenant_id: str) -> dict[str, Any]:
    connection.execute(
        "SELECT set_config('app.current_tenant_id', %s, true)", (tenant_id,)
    )
    customer = connection.execute(
        """
        SELECT id, primary_email
        FROM customers
        WHERE tenant_id = %s
          AND consent_status = 'GRANTED'
          AND metadata->>'scenario' = 'normal_active_control'
        ORDER BY id
        LIMIT 1
        """,
        (tenant_id,),
    ).fetchone()
    if not customer:
        raise RuntimeError(f"No GRANTED synthetic demo customer found for tenant {tenant_id}.")
    event = connection.execute(
        """
        SELECT id, occurred_at
        FROM events
        WHERE tenant_id = %s AND customer_id = %s AND event_type = 'order_placed'
        ORDER BY occurred_at DESC
        LIMIT 1
        """,
        (tenant_id, customer["id"]),
    ).fetchone()
    if not event:
        raise RuntimeError(f"No order event found for the Phase 4 demo customer in {tenant_id}.")

    recommendation_ids = [
        ensure_recommendation(
            connection, tenant_id, customer["id"], event["id"], event["occurred_at"], sequence
        )
        for sequence in (1, 2, 3)
    ]

    for review_case in ("confirm-1", "reject-1", "confirm-2", "reject-2", "confirm-3", "reject-3"):
        source_identifier = "phase4-review-" + review_case + "-" + tenant_id
        connection.execute(
            """
            INSERT INTO identity_links
              (tenant_id, customer_id, source_system, source_identifier,
               identifier_type, match_rule, confidence, status)
            VALUES (%s, %s, 'csv', %s, 'name', 'fuzzy_proposed', 0.50, 'PROPOSED')
            ON CONFLICT (tenant_id, source_system, identifier_type, source_identifier)
            DO NOTHING
            """,
            (tenant_id, customer["id"], source_identifier),
        )
    return {
        "tenant_id": tenant_id,
        "customer_id": str(customer["id"]),
        "recommendation_ids": recommendation_ids,
    }


def main() -> None:
    if len(TENANT_IDS) != 2 or len(set(TENANT_IDS)) != 2:
        raise SystemExit("Exactly two unique Phase 4 demo tenant IDs are required.")
    database_url = os.environ.get("APP_DATABASE_URL")
    if not database_url:
        raise SystemExit("APP_DATABASE_URL is required.")
    output: dict[str, dict[str, Any]] = {}
    with psycopg.connect(database_url, row_factory=dict_row) as connection:
        role = connection.execute(
            "SELECT current_user AS role, COALESCE(rolsuper, false) AS is_superuser "
            "FROM pg_roles WHERE rolname = current_user"
        ).fetchone()
        if not role or role["role"] != "app_user" or role["is_superuser"]:
            raise RuntimeError("Phase 4 demo fixtures must be seeded as non-superuser app_user.")
        with connection.transaction():
            for tenant_id in TENANT_IDS:
                output[tenant_id] = seed_tenant(connection, tenant_id)
    print(json.dumps({"synthetic_only": True, "fixtures": output}, indent=2))


if __name__ == "__main__":
    main()
