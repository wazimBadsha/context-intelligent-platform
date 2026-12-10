from __future__ import annotations

import hashlib
import json
from datetime import timezone
from pathlib import Path
from typing import Any
from uuid import UUID

from jsonschema import Draft202012Validator, FormatChecker
from psycopg import Connection
from psycopg.types.json import Jsonb

from llm.generator import generate_explanation_and_followup
from router.strategy_router import DecisionRequest, StrategyRouter, TenantMaturityProfile
from strategies.item_sim_v1 import generate_item_similarity_candidates
from strategies.ranker_lgbm import score_mature_candidates
from strategies.rules_v1 import generate_rule_candidates

RECOMMENDATION_SCHEMA = Path(__file__).resolve().parents[4] / "contracts" / "recommendation.schema.json"
with RECOMMENDATION_SCHEMA.open("r", encoding="utf-8") as schema_file:
    _SCHEMA = json.load(schema_file)
_VALIDATOR = Draft202012Validator(_SCHEMA, format_checker=FormatChecker())
COOLDOWN_STATUSES = [
    "PENDING_REVIEW", "APPROVED", "EDITED_AND_APPROVED", "EXECUTED",
    "REJECTED", "HOLDOUT_SUPPRESSED",
]

def _count_query(connection: Connection[Any], sql: str, tenant_id: str) -> int:
    row = connection.execute(sql, (tenant_id,)).fetchone()
    if row is None:
        raise RuntimeError("Count query returned no row.")
    return int(row["count"])



def is_deterministic_holdout(tenant_id: str, customer_id: str, action_type: str) -> bool:
    digest = hashlib.sha256((tenant_id + ":" + customer_id + ":" + action_type).encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "big") % 10 == 0


def _evidence(
    connection: Connection[Any],
    tenant_id: str,
    event_ids: list[str],
    detail: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    valid_ids = [str(UUID(item)) for item in event_ids]
    rows = connection.execute(
        "SELECT id, tenant_id, event_type, occurred_at, summary_text "
        "FROM events WHERE tenant_id = %s AND id = ANY(%s::uuid[])",
        (tenant_id, valid_ids),
    ).fetchall()
    if len(rows) != len(set(valid_ids)):
        raise ValueError("Evidence hydration failed: one or more referenced events are not owned by this tenant.")
    facts: list[dict[str, Any]] = []
    refs: list[dict[str, Any]] = []
    for row in rows:
        if str(row["tenant_id"]) != str(tenant_id):
            raise ValueError("Cross-tenant event entered recommendation evidence.")
        fact = str(row["summary_text"] or detail)
        occurred_at = row["occurred_at"].astimezone(timezone.utc).isoformat()
        facts.append({"event_id": str(row["id"]), "fact": fact, "occurred_at": occurred_at})
        refs.append({"event_id": str(row["id"]), "reason": str(row["event_type"]) + " supports the candidate."})
    return facts, refs


def _cooldown_active(
    connection: Connection[Any],
    tenant_id: str,
    customer_id: str | None,
    action_type: str,
    resource_sku: str | None = None,
) -> bool:
    shared_filter = """
      AND action_type = %s
      AND status = ANY(%s::text[])
      AND created_at >= NOW() - INTERVAL '7 days'
      AND (%s::text IS NULL OR suggested_action->>'sku' = %s)
      ORDER BY created_at DESC
      LIMIT 1
    """
    if customer_id is None:
        sql = (
            "SELECT id FROM recommendations WHERE tenant_id = %s "
            "AND customer_id IS NULL " + shared_filter
        )
        parameters = (tenant_id, action_type, COOLDOWN_STATUSES, resource_sku, resource_sku)
    else:
        sql = (
            "SELECT id FROM recommendations WHERE tenant_id = %s "
            "AND customer_id = %s::uuid " + shared_filter
        )
        parameters = (
            tenant_id, customer_id, action_type, COOLDOWN_STATUSES, resource_sku, resource_sku
        )
    row = connection.execute(sql, parameters).fetchone()
    return row is not None

def _customer_record(
    connection: Connection[Any],
    tenant_id: str,
    customer_id: str | None,
) -> dict[str, Any] | None:
    if customer_id is None:
        return None
    row = connection.execute(
        "SELECT id, tenant_id, consent_status, display_name, primary_email, primary_phone_e164 "
        "FROM customers WHERE tenant_id = %s AND id = %s",
        (tenant_id, customer_id),
    ).fetchone()
    if not row:
        raise ValueError("Customer does not exist inside this tenant.")
    if str(row["tenant_id"]) != str(tenant_id):
        raise ValueError("Cross-tenant customer entered policy engine.")
    return dict(row)


def _draft_for_holdout(candidate: dict[str, Any]) -> dict[str, str]:
    return {
        "explanation": str(candidate["observed_detail"]) + " This record is assigned to the non-contact holdout cohort.",
        "draft_message": "No outreach will be drafted or sent for this holdout record.",
    }


def persist_recommendation_candidates(
    connection: Connection[Any],
    tenant_id: str,
    candidates: list[dict[str, Any]],
    router: StrategyRouter | None = None,
    maturity: TenantMaturityProfile | None = None,
    draft_generator: Any = generate_explanation_and_followup,
) -> dict[str, int]:
    """Apply consent, cooldown, holdout and schema policy before persisting recommendations."""
    router = router or StrategyRouter()
    summary = {"created": 0, "suppressed_consent": 0, "suppressed_cooldown": 0, "holdout": 0}
    for candidate in candidates:
        if str(candidate.get("tenant_id")) != str(tenant_id):
            raise ValueError("Candidate tenant does not match the active tenant transaction.")
        customer_id = str(candidate["customer_id"]) if candidate.get("customer_id") else None
        customer = _customer_record(connection, tenant_id, customer_id)
        if customer_id is not None and (not customer or customer["consent_status"] != "GRANTED"):
            summary["suppressed_consent"] += 1
            continue
        action_type = str(candidate["action_type"])
        resource_sku = str(candidate["sku"]) if action_type == "stock_check" else None
        if _cooldown_active(connection, tenant_id, customer_id, action_type, resource_sku):
            summary["suppressed_cooldown"] += 1
            continue

        decision = DecisionRequest(
            tenant_id=tenant_id,
            decision_type=str(candidate.get("decision_type", action_type)),
            risk_level=str(candidate.get("risk_level", "low")),
            maturity=maturity or TenantMaturityProfile(tenant_id, 0, 0, 0),
        )
        selected_strategy = router.select_tier(decision).value
        if action_type in {"resolve_complaint", "stock_check", "quote_followup", "winback_followup"}:
            selected_strategy = "rules_and_stats_v1"
        if selected_strategy == "lgbm_ranker_v1" and not candidate.get("ranker_scored"):
            selected_strategy = (
                "classical_item_sim_v1"
                if action_type == "cross_sell" and candidate.get("strategy_used") == "classical_item_sim_v1"
                else "rules_and_stats_v1"
            )
        if action_type == "cross_sell" and selected_strategy == "rules_and_stats_v1" and candidate.get("strategy_used") == "classical_item_sim_v1":
            selected_strategy = "classical_item_sim_v1"

        evidence_ids = list(candidate.get("evidence_event_ids") or candidate.get("event_ids") or [])
        if not evidence_ids:
            raise ValueError("A recommendation requires at least one evidence event.")
        observed_facts, evidence_refs = _evidence(
            connection, tenant_id, evidence_ids, str(candidate["observed_detail"])
        )
        inferred = [{
            "hypothesis": str(candidate["observed_detail"]),
            "metric_name": str(candidate.get("metric_name", "event_count")),
            "metric_value": candidate.get("metric_value", len(evidence_ids)),
            "confidence": float(candidate["confidence"]),
        }]
        gaps = ["Connected source data may omit offline interactions or replies outside the integrated channels."]
        is_holdout = bool(
            customer_id
            and action_type in {"winback_followup", "quote_followup", "cross_sell"}
            and is_deterministic_holdout(tenant_id, customer_id, action_type)
        )
        recommendation: dict[str, Any] = {
            "tenant_id": tenant_id, "customer_id": customer_id,
            "action_type": action_type, "strategy_used": selected_strategy,
            "priority_score": float(candidate["priority_score"]), "confidence": float(candidate["confidence"]),
            "title": str(candidate["title"])[:140], "explanation": str(candidate["observed_detail"]),
            "observed_facts": observed_facts, "inferred_signals": inferred, "unknown_gaps": gaps,
            "uncertainty_notes": "This is an operational signal, not a verified causal explanation.",
            "is_holdout": is_holdout, "evidence_refs": evidence_refs,
            "suggested_action": {
                "channel": str(candidate["channel"]),
                "recipient": "inventory_manager" if customer_id is None else "[CUSTOMER_1]",
                "subject": "Inventory threshold review" if customer_id is None else "Follow-up regarding your recent activity",
                "draft_message": "Review stock for " + str(candidate.get("sku", "the item")) + "."
                if customer_id is None else "A human-reviewed follow-up draft will be prepared.",
                **({"sku": str(candidate["sku"])} if action_type == "stock_check" else {}),
            },
        }
        hydrated_events = connection.execute(
            "SELECT id, tenant_id, event_type, occurred_at, summary_text FROM events "
            "WHERE tenant_id = %s AND id = ANY(%s::uuid[])",
            (tenant_id, evidence_ids),
        ).fetchall()
        event_records = [dict(event) for event in hydrated_events]
        for event in event_records:
            if str(event["tenant_id"]) != str(tenant_id):
                raise ValueError("Cross-tenant event entered LLM context.")
        if is_holdout:
            generated = _draft_for_holdout(candidate)
            status = "HOLDOUT_SUPPRESSED"
            summary["holdout"] += 1
        else:
            generated = draft_generator(connection, tenant_id, customer, event_records, recommendation)
            status = "PENDING_REVIEW"
        recommendation["explanation"] = generated["explanation"]
        recommendation["suggested_action"]["draft_message"] = generated["draft_message"]
        recommendation["status"] = status
        errors = sorted(_VALIDATOR.iter_errors(recommendation), key=lambda error: list(error.path))
        if errors:
            raise ValueError(
                "Recommendation schema validation failed: " + "; ".join(error.message for error in errors)
            )
        persisted = connection.execute(
            """
            INSERT INTO recommendations
              (tenant_id, customer_id, action_type, strategy_used, priority_score, confidence,
               title, explanation, observed_facts, inferred_signals, unknown_gaps,
               uncertainty_notes, evidence_refs, suggested_action, is_holdout, status)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            RETURNING id
            """,
            (
                tenant_id, customer_id, action_type, selected_strategy,
                recommendation["priority_score"], recommendation["confidence"],
                recommendation["title"], recommendation["explanation"],
                Jsonb(observed_facts), Jsonb(inferred), Jsonb(gaps),
                recommendation["uncertainty_notes"], Jsonb(evidence_refs),
                Jsonb(recommendation["suggested_action"]), is_holdout, status,
            ),
        ).fetchone()
        if not persisted:
            raise RuntimeError("Recommendation insert did not return an ID.")
        if is_holdout:
            recommendation_id = str(persisted["id"])
            connection.execute(
                """
                INSERT INTO action_outcomes
                  (tenant_id, recommendation_id, idempotency_key, attribution_type,
                   delivery_status, outcome_status, measured_at)
                VALUES (%s, %s, %s, 'HOLDOUT_CONTROL', 'HOLDOUT_SKIPPED', 'PENDING', NOW())
                ON CONFLICT (tenant_id, recommendation_id) DO NOTHING
                """,
                (tenant_id, recommendation_id, "holdout:" + recommendation_id),
            )
        summary["created"] += 1
    return summary


def generate_tenant_recommendations(
    connection: Connection[Any],
    tenant_id: str,
    reference_time: Any = None,
) -> dict[str, int]:
    """Generate deterministic customer/stock candidates and maturity-gated cross-sell candidates."""
    from features.feature_generation import generate_customer_features, generate_sku_features

    customer_features = generate_customer_features(connection, tenant_id, reference_time)
    sku_features = generate_sku_features(connection, tenant_id)
    total_orders = _count_query(
        connection,
        "SELECT COUNT(*) AS count FROM events WHERE tenant_id = %s AND event_type = 'order_placed'",
        tenant_id,
    )
    total_customers = _count_query(
        connection,
        "SELECT COUNT(*) AS count FROM customers WHERE tenant_id = %s",
        tenant_id,
    )
    labeled = _count_query(
        connection,
        """
        SELECT COUNT(*) AS count FROM action_outcomes
        WHERE tenant_id = %s
          AND attribution_type = 'INTERVENTION'
          AND outcome_status IN ('CONVERTED', 'REPLIED', 'NO_RESPONSE', 'NEGATIVE')
        """,
        tenant_id,
    )
    maturity = TenantMaturityProfile(tenant_id, total_customers, total_orders, labeled)
    candidates = generate_rule_candidates(
        customer_features.to_dict(orient="records"),
        sku_features.to_dict(orient="records"),
    )
    if total_orders >= 200:
        candidates.extend(generate_item_similarity_candidates(connection, tenant_id))
    score_mature_candidates(connection, tenant_id, candidates, total_orders, labeled)
    return persist_recommendation_candidates(connection, tenant_id, candidates, maturity=maturity)
