from __future__ import annotations

from typing import Any

from strategies.stats_v1 import deterministic_priority


def generate_rule_candidates(
    customer_features: list[dict[str, Any]],
    sku_features: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    candidates: list[dict[str, Any]] = []
    for feature in customer_features:
        if feature.get("consent_status") != "GRANTED":
            continue
        common = {
            "tenant_id": feature["tenant_id"],
            "customer_id": feature["customer_id"],
            "customer_feature": feature,
            "event_ids": list(feature.get("event_ids") or []),
            "risk_level": "high",
        }
        if feature.get("open_complaint") or feature.get("delivery_sla_breach"):
            score, confidence = deterministic_priority("resolve_complaint", feature)
            complaint_evidence = list(feature.get("open_complaint_event_ids") or [])
            complaint_evidence.extend(feature.get("delivery_sla_breach_event_ids") or [])
            complaint_evidence.extend(feature.get("message_received_event_ids") or [])
            candidates.append({
                **common, "action_type": "resolve_complaint", "strategy_used": "rules_and_stats_v1",
                "priority_score": score, "confidence": confidence,
                "title": "Resolve open delivery complaint", "decision_type": "complaint_triage",
                "channel": "whatsapp", "observed_detail": "A delivery complaint remains open after an observed delivery SLA breach.",
                "metric_name": "delivery_sla_breach_count",
                "metric_value": feature.get("delivery_sla_breach_count", 0),
                "evidence_event_ids": list(dict.fromkeys(complaint_evidence)) or feature.get("event_ids", [])[-2:],
            })
        quote_age = feature.get("unanswered_quote_age_hours")
        if quote_age is not None and float(quote_age) > 72:
            score, confidence = deterministic_priority("quote_followup", feature)
            candidates.append({
                **common, "risk_level": "medium", "action_type": "quote_followup",
                "strategy_used": "rules_and_stats_v1", "priority_score": score,
                "confidence": confidence, "title": "Follow up on unanswered bulk/service quote",
                "decision_type": "overdue_quote", "channel": "email",
                "observed_detail": "A sent bulk/service quote has no recorded response after 72 hours.",
                "metric_name": "unanswered_quote_age_hours", "metric_value": quote_age,
                "evidence_event_ids": feature.get("unanswered_quote_event_ids") or feature.get("event_ids", [])[-1:],
            })
        drift = feature.get("interval_drift_ratio")
        if drift is not None and float(drift) > 1.5:
            score, confidence = deterministic_priority("winback_followup", feature)
            candidates.append({
                **common, "risk_level": "medium", "action_type": "winback_followup",
                "strategy_used": "rules_and_stats_v1", "priority_score": score,
                "confidence": confidence, "title": "Review lapsed repeat-purchase interval",
                "decision_type": "interval_drift", "channel": "email",
                "observed_detail": "Time since the last order exceeds 1.5 times the historical purchase interval.",
                "metric_name": "interval_drift_ratio", "metric_value": drift,
                "evidence_event_ids": feature.get("event_ids", [])[-2:],
            })
    for sku in sku_features:
        if sku.get("stock_below_threshold"):
            score, confidence = deterministic_priority("stock_check", sku)
            candidates.append({
                "tenant_id": sku["tenant_id"], "customer_id": None,
                "customer_feature": None, "event_ids": [sku["event_id"]],
                "evidence_event_ids": [sku["event_id"]], "action_type": "stock_check",
                "strategy_used": "rules_and_stats_v1", "priority_score": score,
                "confidence": confidence, "title": "Review low-stock reorder threshold",
                "decision_type": "stock_check", "risk_level": "high", "channel": "internal_task",
                "observed_detail": "SKU " + str(sku["sku"]) + " is at or below its configured reorder point.",
                "metric_name": "stock_to_reorder_point_ratio",
                "metric_value": float(sku["current_stock"]) / max(float(sku["reorder_point"]), 1.0),
                "sku": sku["sku"], "current_stock": sku["current_stock"],
                "reorder_point": sku["reorder_point"],
            })
    return candidates
