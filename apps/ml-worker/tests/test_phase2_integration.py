from __future__ import annotations

import json
from typing import Any

import pytest

from db import tenant_transaction
from llm.generator import build_prompt_context
from memory.temporal_memory import materialize_temporal_memory
from strategies import policy_engine


def _count(connection: Any, sql: str, values: tuple[Any, ...] = ()) -> int:
    row = connection.execute(sql, values).fetchone()
    return int(row["count"])


def test_two_tenant_synthetic_fixture_covers_all_six_scenarios(
    phase2_tenant_ids: list[str],
    phase2_run_results: dict[str, dict[str, int]],
) -> None:
    for tenant_id in phase2_tenant_ids:
        with tenant_transaction(tenant_id) as connection:
            assert _count(connection, "SELECT COUNT(*) FROM customers WHERE tenant_id = %s", (tenant_id,)) == 100
            assert _count(connection, "SELECT COUNT(*) FROM events WHERE tenant_id = %s AND event_type = 'order_placed'", (tenant_id,)) >= 200
            for event_type in ("order_delivered", "message_received", "complaint_opened", "quote_sent", "inventory_updated"):
                assert _count(connection, "SELECT COUNT(*) FROM events WHERE tenant_id = %s AND event_type = %s", (tenant_id, event_type)) > 0
            scenarios = connection.execute(
                "SELECT metadata->>'scenario' AS scenario, COUNT(*) AS count FROM customers "
                "WHERE tenant_id = %s GROUP BY metadata->>'scenario'",
                (tenant_id,),
            ).fetchall()
            names = {row["scenario"] for row in scenarios}
            assert {
                "lapsed_high_value_repeat", "unresolved_whatsapp_complaint",
                "unanswered_email_quote", "complementary_cross_sell",
                "normal_active_control", "revoked_consent_control",
            }.issubset(names)


def test_feature_engine_detects_lapse_complaint_quote_and_stock_flags(
    phase2_tenant_ids: list[str],
    phase2_run_results: dict[str, dict[str, int]],
) -> None:
    from features.feature_generation import generate_customer_features, generate_sku_features

    tenant_id = phase2_tenant_ids[0]
    with tenant_transaction(tenant_id) as connection:
        features = generate_customer_features(connection, tenant_id)
        assert bool(features["interval_drift_ratio"].fillna(0).gt(1.5).any())
        assert bool(features["delivery_sla_breach"].any())
        assert bool(features["open_complaint"].any())
        assert bool(features["unanswered_quote_age_hours"].fillna(0).gt(72).any())
        sku = generate_sku_features(connection, tenant_id)
        assert bool(sku["stock_below_threshold"].any())


def test_recommendations_respect_consent_normal_controls_cooldown_and_stock_null(
    phase2_tenant_ids: list[str],
    phase2_run_results: dict[str, dict[str, int]],
) -> None:
    tenant_id = phase2_tenant_ids[0]
    with tenant_transaction(tenant_id) as connection:
        normal_count = _count(
            connection,
            """
            SELECT COUNT(*) FROM recommendations r
            JOIN customers c ON c.id = r.customer_id AND c.tenant_id = r.tenant_id
            WHERE r.tenant_id = %s AND c.metadata->>'scenario' IN ('normal_active_control', 'revoked_consent_control')
            """,
            (tenant_id,),
        )
        assert normal_count == 0
        revoked = _count(
            connection,
            "SELECT COUNT(*) FROM customers WHERE tenant_id = %s AND consent_status = 'REVOKED'",
            (tenant_id,),
        )
        assert revoked >= 1
        stock = connection.execute(
            "SELECT customer_id, status, observed_facts, inferred_signals, unknown_gaps, evidence_refs, suggested_action "
            "FROM recommendations WHERE tenant_id = %s AND action_type = 'stock_check'",
            (tenant_id,),
        ).fetchall()
        assert stock
        for row in stock:
            assert row["customer_id"] is None
            assert row["suggested_action"]["channel"] == "internal_task"
            assert row["observed_facts"] and row["inferred_signals"] and row["unknown_gaps"] is not None
            assert row["evidence_refs"]
        before = _count(connection, "SELECT COUNT(*) FROM recommendations WHERE tenant_id = %s", (tenant_id,))
    again = policy_engine  # the tenant worker rerun uses the same candidate generation and cooldown index
    from worker import run_tenant
    result = run_tenant(tenant_id)
    assert result["suppressed_cooldown"] > 0
    with tenant_transaction(tenant_id) as connection:
        after = _count(connection, "SELECT COUNT(*) FROM recommendations WHERE tenant_id = %s", (tenant_id,))
    assert after == before
    assert again is policy_engine


def test_holdout_persists_without_invoking_llm_drafter(
    phase2_tenant_ids: list[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant_id = phase2_tenant_ids[0]
    with tenant_transaction(tenant_id) as connection:
        source = connection.execute(
            """
            SELECT c.id AS customer_id, e.id AS event_id
            FROM customers c JOIN events e ON e.tenant_id = c.tenant_id AND e.customer_id = c.id
            WHERE c.tenant_id = %s AND c.metadata->>'scenario' = 'lapsed_high_value_repeat'
            ORDER BY c.id LIMIT 1
            """,
            (tenant_id,),
        ).fetchone()
        assert source
        customer_id = str(source["customer_id"])
        event_id = str(source["event_id"])
        monkeypatch.setattr(policy_engine, "is_deterministic_holdout", lambda *_args: True)
        calls: list[str] = []

        def forbidden_drafter(*_args: Any, **_kwargs: Any) -> dict[str, str]:
            calls.append("called")
            return {"explanation": "unexpected", "draft_message": "unexpected"}

        outcome = policy_engine.persist_recommendation_candidates(
            connection,
            tenant_id,
            [{
                "tenant_id": tenant_id, "customer_id": customer_id,
                "action_type": "cross_sell", "strategy_used": "classical_item_sim_v1",
                "priority_score": 0.5, "confidence": 0.7, "title": "Holdout policy test",
                "decision_type": "cross_sell", "risk_level": "low", "channel": "email",
                "observed_detail": "Synthetic event evidence is available.",
                "metric_name": "test_metric", "metric_value": 1,
                "evidence_event_ids": [event_id],
            }],
            draft_generator=forbidden_drafter,
        )
        assert outcome["holdout"] == 1
        assert calls == []
        stored = connection.execute(
            "SELECT is_holdout, status FROM recommendations WHERE tenant_id = %s AND customer_id = %s AND title = 'Holdout policy test'",
            (tenant_id, customer_id),
        ).fetchone()
        assert stored and stored["is_holdout"] is True and stored["status"] == "HOLDOUT_SUPPRESSED"


def test_worker_temporal_memory_recommendations_and_prompt_context_are_tenant_isolated(
    phase2_tenant_ids: list[str],
    phase2_run_results: dict[str, dict[str, int]],
) -> None:
    tenant_a, tenant_b = phase2_tenant_ids
    materialize_temporal_memory(tenant_a)
    with tenant_transaction(tenant_a) as connection:
        memories = connection.execute("SELECT tenant_id, customer_id, source_event_ids FROM customer_memory_items").fetchall()
        recs = connection.execute("SELECT tenant_id, customer_id, observed_facts FROM recommendations").fetchall()
        events = connection.execute("SELECT id, tenant_id, event_type, occurred_at, summary_text FROM events ORDER BY occurred_at LIMIT 5").fetchall()
        customer = connection.execute(
            "SELECT id, tenant_id, display_name, primary_email, primary_phone_e164 FROM customers ORDER BY id LIMIT 1"
        ).fetchone()
        recommendation = connection.execute(
            "SELECT tenant_id, action_type, title, observed_facts, inferred_signals, unknown_gaps "
            "FROM recommendations ORDER BY created_at LIMIT 1"
        ).fetchone()
        assert memories and recs and events and customer and recommendation
        assert all(str(row["tenant_id"]) == tenant_a for row in memories + recs + events)
        assert all(str(row["customer_id"]) != "" for row in memories)
        context = build_prompt_context(
            tenant_a, dict(customer), [dict(events[0])],
            {
                "tenant_id": tenant_a,
                "action_type": recommendation["action_type"],
                "title": recommendation["title"],
                "observed_facts": recommendation["observed_facts"],
                "inferred_signals": recommendation["inferred_signals"],
                "unknown_gaps": recommendation["unknown_gaps"],
            },
        )
        assert context["tenant_id"] == tenant_a
        assert all(row["tenant_id"] == tenant_a for row in memories + recs + events)

    with tenant_transaction(tenant_b) as connection:
        foreign_customer = connection.execute(
            "SELECT id, tenant_id, display_name, primary_email, primary_phone_e164 FROM customers ORDER BY id LIMIT 1"
        ).fetchone()
        foreign_event = connection.execute(
            "SELECT id, tenant_id, event_type, occurred_at, summary_text FROM events ORDER BY occurred_at LIMIT 1"
        ).fetchone()
        assert foreign_customer and foreign_event
        with pytest.raises(ValueError, match="Tenant ownership"):
            build_prompt_context(
                tenant_a,
                dict(foreign_customer),
                [dict(foreign_event)],
                {
                    "tenant_id": tenant_a,
                    "action_type": "winback_followup",
                    "title": "Isolation check",
                    "observed_facts": [],
                    "inferred_signals": [],
                    "unknown_gaps": [],
                },
            )
    with tenant_transaction(tenant_a) as connection:
        tiers = connection.execute(
            "SELECT memory_tier, COUNT(*) AS count FROM customer_memory_items GROUP BY memory_tier"
        ).fetchall()
        assert {row["memory_tier"] for row in tiers} == {"session", "recent", "long_term"}
