from __future__ import annotations

from typing import Any


def deterministic_priority(action_type: str, features: dict[str, Any]) -> tuple[float, float]:
    """Return bounded priority/confidence scores from observable operational metrics."""
    if action_type == "resolve_complaint":
        return 0.98, 0.99
    if action_type == "stock_check":
        ratio = float(features.get("current_stock", 0)) / max(float(features.get("reorder_point", 1)), 1.0)
        return min(0.99, max(0.75, 1.0 - (ratio * 0.1))), 0.98
    if action_type == "quote_followup":
        age_hours = float(features.get("unanswered_quote_age_hours", 72.0))
        return min(0.95, 0.65 + (age_hours / 720.0)), 0.88
    if action_type == "winback_followup":
        drift = float(features.get("interval_drift_ratio", 1.5))
        return min(0.9, 0.55 + (drift / 10.0)), 0.82
    if action_type == "cross_sell":
        return 0.42, 0.7
    return 0.25, 0.5
