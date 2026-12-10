from __future__ import annotations

import json

from db import tenant_transaction
from strategies.policy_engine import _cooldown_active


def test_rejected_recommendation_enforces_seven_day_contact_cooldown(
    phase2_tenant_ids: list[str],
) -> None:
    tenant_id = phase2_tenant_ids[0]
    with tenant_transaction(tenant_id) as connection:
        customer = connection.execute(
            """
            SELECT customer.id
            FROM customers customer
            WHERE customer.tenant_id = %s
              AND customer.consent_status = 'GRANTED'
              AND NOT EXISTS (
                SELECT 1 FROM recommendations existing
                WHERE existing.tenant_id = customer.tenant_id
                  AND existing.customer_id = customer.id
                  AND existing.created_at >= NOW() - INTERVAL '7 days'
              )
            ORDER BY customer.id
            LIMIT 1
            """,
            (tenant_id,),
        ).fetchone()
        assert customer
        customer_id = str(customer["id"])
        event = connection.execute(
            "SELECT id FROM events WHERE tenant_id = %s AND customer_id = %s ORDER BY occurred_at DESC LIMIT 1",
            (tenant_id, customer_id),
        ).fetchone()
        assert event

        connection.execute(
            """
            INSERT INTO recommendations
              (tenant_id, customer_id, action_type, strategy_used, priority_score, confidence,
               title, explanation, observed_facts, inferred_signals, unknown_gaps, evidence_refs,
               suggested_action, status)
            VALUES (%s, %s, 'winback_followup', 'rules_and_stats_v1', 0.7, 0.8,
                    'Rejected cooldown regression', 'Synthetic rejection evidence',
                    %s::jsonb, %s::jsonb, '[]'::jsonb, %s::jsonb,
                    %s::jsonb, 'REJECTED')
            """,
            (
                tenant_id, customer_id,
                json.dumps([{"event_id": str(event["id"]), "fact": "Synthetic recent order."}]),
                json.dumps([{"hypothesis": "A recent event exists.", "confidence": 0.8}]),
                json.dumps([{"event_id": str(event["id"]), "reason": "Synthetic support."}]),
                json.dumps({
                    "channel": "email",
                    "recipient": "[CUSTOMER_1]",
                    "draft_message": "No further outreach until cooldown expires."
                }),
            ),
        )
        assert _cooldown_active(connection, tenant_id, customer_id, "winback_followup") is True
