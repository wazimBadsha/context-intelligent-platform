from __future__ import annotations

from typing import Any
from uuid import NAMESPACE_URL, uuid5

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
                "SELECT metadata->>'scenario' AS scenario FROM customers WHERE tenant_id = %s",
                (tenant_id,),
            ).fetchall()
            names = {row["scenario"] for row in scenarios}
            assert {
                "lapsed_high_value_repeat", "unresolved_whatsapp_complaint",
                "unanswered_email_quote", "complementary_cross_sell",
                "normal_active_control", "revoked_consent_control",
            }.issubset(names)
            cross_sell = _count(
                connection,
                "SELECT COUNT(*) FROM recommendations WHERE tenant_id = %s AND action_type = 'cross_sell'",
                (tenant_id,),
            )
            assert cross_sell > 0
            lapsed_values = connection.execute(
                """
                SELECT AVG((event.payload->>'synthetic_value_inr')::numeric) AS average_value
                FROM events event JOIN customers customer
                  ON customer.id = event.customer_id AND customer.tenant_id = event.tenant_id
                WHERE event.tenant_id = %s
                  AND customer.metadata->>'scenario' = 'lapsed_high_value_repeat'
                  AND event.event_type = 'order_placed'
                """,
                (tenant_id,),
            ).fetchone()
            assert float(lapsed_values["average_value"]) > 5000.0
            complaint = connection.execute(
                "SELECT observed_facts FROM recommendations "
                "WHERE tenant_id = %s AND action_type = 'resolve_complaint' LIMIT 1",
                (tenant_id,),
            ).fetchone()
            assert complaint
            complaint_ids = [str(item["event_id"]) for item in complaint["observed_facts"]]
            event_types = connection.execute(
                "SELECT DISTINCT event_type FROM events WHERE tenant_id = %s AND id = ANY(%s::uuid[])",
                (tenant_id, complaint_ids),
            ).fetchall()
            assert {"order_delivered", "message_received", "complaint_opened"}.issubset(
                {row["event_type"] for row in event_types}
            )


def test_feature_engine_detects_lapse_complaint_quote_and_stock_flags(
    phase2_tenant_ids: list[str],
    phase2_run_results: dict[str, dict[str, int]],
    phase2_reference_time: Any,
) -> None:
    from features.feature_generation import generate_customer_features, generate_sku_features

    tenant_id = phase2_tenant_ids[0]
    with tenant_transaction(tenant_id) as connection:
        features = generate_customer_features(connection, tenant_id, phase2_reference_time)
        assert bool(features["interval_drift_ratio"].fillna(0).gt(1.5).any())
        assert bool(features["delivery_sla_breach"].any())
        assert bool(features["open_complaint"].any())
        assert bool(features["unanswered_quote_age_hours"].fillna(0).gt(72).any())
        sku = generate_sku_features(connection, tenant_id)
        assert bool(sku["stock_below_threshold"].any())


def test_recommendations_respect_consent_normal_controls_cooldown_and_stock_null(
    phase2_tenant_ids: list[str],
    phase2_run_results: dict[str, dict[str, int]],
    phase2_reference_time: Any,
) -> None:
    tenant_id = phase2_tenant_ids[0]
    with tenant_transaction(tenant_id) as connection:
        normal_count = _count(
            connection,
            """
            SELECT COUNT(*) FROM recommendations r
            JOIN customers c ON c.id = r.customer_id AND c.tenant_id = r.tenant_id
            WHERE r.tenant_id = %s
              AND c.metadata->>'scenario' IN ('normal_active_control', 'revoked_consent_control')
              AND r.title <> 'Holdout policy test'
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
        assert len(stock) == 3
        for row in stock:
            assert row["customer_id"] is None
            assert row["status"] == "PENDING_REVIEW"
            assert row["suggested_action"]["channel"] == "internal_task"
            assert row["suggested_action"]["sku"]
            assert row["observed_facts"] and row["inferred_signals"] and row["unknown_gaps"]
            assert row["evidence_refs"]
            for fact in row["observed_facts"]:
                assert fact["event_id"] and fact["occurred_at"]
            for signal in row["inferred_signals"]:
                assert signal["hypothesis"] and signal["metric_name"] and signal["confidence"] is not None
        cross_sell = connection.execute(
            "SELECT customer_id FROM recommendations WHERE tenant_id = %s AND action_type = 'cross_sell' AND status = 'PENDING_REVIEW' LIMIT 1",
            (tenant_id,),
        ).fetchone()
        assert cross_sell
        assert policy_engine._cooldown_active(
            connection, tenant_id, str(cross_sell["customer_id"]), "winback_followup"
        ) is True
        before = _count(connection, "SELECT COUNT(*) FROM recommendations WHERE tenant_id = %s", (tenant_id,))
    from worker import run_tenant
    result = run_tenant(tenant_id, phase2_reference_time)
    assert result["suppressed_cooldown"] > 0
    with tenant_transaction(tenant_id) as connection:
        after = _count(connection, "SELECT COUNT(*) FROM recommendations WHERE tenant_id = %s", (tenant_id,))
    assert after == before


def test_revoked_customer_is_suppressed_even_when_candidate_is_offered(
    phase2_tenant_ids: list[str],
) -> None:
    tenant_id = phase2_tenant_ids[0]
    with tenant_transaction(tenant_id) as connection:
        row = connection.execute(
            """
            SELECT customer.id, event.id AS event_id
            FROM customers customer
            JOIN events event ON event.tenant_id = customer.tenant_id AND event.customer_id = customer.id
            WHERE customer.tenant_id = %s AND customer.consent_status = 'REVOKED'
            ORDER BY event.occurred_at DESC LIMIT 1
            """,
            (tenant_id,),
        ).fetchone()
        assert row
        result = policy_engine.persist_recommendation_candidates(
            connection,
            tenant_id,
            [{
                "tenant_id": tenant_id, "customer_id": str(row["id"]),
                "action_type": "winback_followup", "strategy_used": "rules_and_stats_v1",
                "priority_score": 0.8, "confidence": 0.8, "title": "Consent suppression",
                "decision_type": "customer_followup", "risk_level": "low", "channel": "email",
                "observed_detail": "A synthetic event was selected to test consent enforcement.",
                "evidence_event_ids": [str(row["event_id"])],
            }],
        )
        assert result["suppressed_consent"] == 1
        assert result["created"] == 0


def test_deterministic_holdout_assignment_is_approximately_ten_percent() -> None:
    tenant_id = "20000000-0000-4000-8000-000000000001"
    samples = [
        policy_engine.is_deterministic_holdout(
            tenant_id, str(uuid5(NAMESPACE_URL, "synthetic-customer-" + str(index))), "winback_followup"
        )
        for index in range(1000)
    ]
    rate = sum(samples) / len(samples)
    assert 0.07 <= rate <= 0.13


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
            WHERE c.tenant_id = %s AND c.metadata->>'scenario' = 'normal_active_control'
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
        control = connection.execute(
            """
            SELECT attribution_type, delivery_status, outcome_status
            FROM action_outcomes
            WHERE tenant_id = %s AND recommendation_id = (
                SELECT id FROM recommendations
                WHERE tenant_id = %s AND customer_id = %s AND title = 'Holdout policy test'
            )
            """,
            (tenant_id, tenant_id, customer_id),
        ).fetchone()
        assert control
        assert control["attribution_type"] == "HOLDOUT_CONTROL"
        assert control["delivery_status"] == "HOLDOUT_SKIPPED"
        assert control["outcome_status"] == "PENDING"


def test_worker_temporal_memory_recommendations_and_prompt_context_are_tenant_isolated(
    phase2_tenant_ids: list[str],
    phase2_run_results: dict[str, dict[str, int]],
) -> None:
    tenant_a, tenant_b = phase2_tenant_ids
    materialize_temporal_memory(tenant_a)
    with tenant_transaction(tenant_a) as connection:
        memories = connection.execute(
            "SELECT tenant_id, customer_id, memory_tier, memory_value, source_event_ids "
            "FROM customer_memory_items WHERE tenant_id = %s",
            (tenant_a,),
        ).fetchall()
        recs = connection.execute("SELECT tenant_id, customer_id, observed_facts FROM recommendations WHERE tenant_id = %s", (tenant_a,)).fetchall()
        recommendation = connection.execute(
            "SELECT tenant_id, customer_id, action_type, title, observed_facts, inferred_signals, unknown_gaps "
            "FROM recommendations WHERE tenant_id = %s AND action_type = 'cross_sell' ORDER BY created_at LIMIT 1",
            (tenant_a,),
        ).fetchone()
        assert recommendation
        evidence_ids = [str(item["event_id"]) for item in recommendation["observed_facts"]]
        events = connection.execute(
            "SELECT id, tenant_id, event_type, occurred_at, summary_text FROM events "
            "WHERE tenant_id = %s AND id = ANY(%s::uuid[])",
            (tenant_a, evidence_ids),
        ).fetchall()
        customer = connection.execute(
            "SELECT id, tenant_id, display_name, primary_email, primary_phone_e164 FROM customers "
            "WHERE tenant_id = %s AND id = %s",
            (tenant_a, recommendation["customer_id"]),
        ).fetchone()
        assert memories and recs and events and customer
        assert all(str(row["tenant_id"]) == tenant_a for row in memories + recs + events)
        long_term = next(row for row in memories if row["memory_tier"] == "long_term")
        assert "order_frequency" in long_term["memory_value"]
        assert "product_category_counts" in long_term["memory_value"]
        assert long_term["source_event_ids"]
        context = build_prompt_context(
            tenant_a, dict(customer), [dict(event) for event in events],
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

    with tenant_transaction(tenant_b) as connection:
        foreign_customer = connection.execute(
            "SELECT id, tenant_id, display_name, primary_email, primary_phone_e164 FROM customers "
            "WHERE tenant_id = %s ORDER BY id LIMIT 1",
            (tenant_b,),
        ).fetchone()
        foreign_event = connection.execute(
            "SELECT id, tenant_id, event_type, occurred_at, summary_text FROM events "
            "WHERE tenant_id = %s ORDER BY occurred_at LIMIT 1",
            (tenant_b,),
        ).fetchone()
        assert foreign_customer and foreign_event
        with pytest.raises(ValueError, match="Tenant ownership"):
            build_prompt_context(
                tenant_a,
                dict(foreign_customer),
                [dict(foreign_event)],
                {
                    "tenant_id": tenant_a, "action_type": "winback_followup",
                    "title": "Isolation check", "observed_facts": [],
                    "inferred_signals": [], "unknown_gaps": [],
                },
            )
    with tenant_transaction(tenant_a) as connection:
        tiers = connection.execute(
            "SELECT memory_tier, COUNT(*) AS count FROM customer_memory_items WHERE tenant_id = %s GROUP BY memory_tier",
            (tenant_a,),
        ).fetchall()
        assert {row["memory_tier"] for row in tiers} == {"session", "recent", "long_term"}


def test_offline_llm_fallback_is_cached_and_tenant_budgets_are_isolated(
    phase2_tenant_ids: list[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from llm import generator

    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.setenv("LLM_TENANT_MONTHLY_TOKEN_CAP", "100")
    calls: list[str] = []

    def forbidden_model_call(_prompt: str) -> dict[str, str]:
        calls.append("called")
        raise AssertionError("External model call must not occur in offline CI.")

    monkeypatch.setattr(generator, "_call_openai", forbidden_model_call)
    tenant_a, tenant_b = phase2_tenant_ids
    for tenant_id in phase2_tenant_ids:
        with tenant_transaction(tenant_id) as connection:
            customer = connection.execute(
                "SELECT id, tenant_id, display_name, primary_email, primary_phone_e164 "
                "FROM customers WHERE tenant_id = %s ORDER BY id LIMIT 1",
                (tenant_id,),
            ).fetchone()
            event = connection.execute(
                "SELECT id, tenant_id, event_type, occurred_at, summary_text "
                "FROM events WHERE tenant_id = %s ORDER BY occurred_at LIMIT 1",
                (tenant_id,),
            ).fetchone()
            assert customer and event
            recommendation = {
                "tenant_id": tenant_id, "action_type": "winback_followup", "title": "Offline fallback test",
                "observed_facts": [{
                    "event_id": str(event["id"]), "fact": "Synthetic order event is available.",
                    "occurred_at": event["occurred_at"].isoformat(),
                }],
                "inferred_signals": [{"hypothesis": "A synthetic event is present.", "confidence": 0.8}],
                "unknown_gaps": ["Offline store events are not connected."],
            }
            first = generator.generate_explanation_and_followup(
                connection, tenant_id, dict(customer), [dict(event)], recommendation
            )
            second = generator.generate_explanation_and_followup(
                connection, tenant_id, dict(customer), [dict(event)], recommendation
            )
            assert first == second
            assert _count(connection, "SELECT COUNT(*) FROM llm_prompt_cache WHERE tenant_id = %s", (tenant_id,)) >= 1
            initial_reservation = 25 if tenant_id == tenant_a else 10
            assert generator._reserve_monthly_tokens(connection, tenant_id, initial_reservation)
    with tenant_transaction(tenant_a) as connection:
        assert not generator._reserve_monthly_tokens(connection, tenant_a, 80)
    with tenant_transaction(tenant_b) as connection:
        assert generator._reserve_monthly_tokens(connection, tenant_b, 80)
    assert calls == []
