from __future__ import annotations

import math
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from statistics import median
from typing import Any
from uuid import UUID

from db import tenant_transaction

TIER_CONFIG: dict[str, tuple[float, float]] = {
    "session": (1.0, 1.0),
    "recent": (0.85, 14.0),
    "long_term": (0.7, 180.0),
}


def _aware(value: datetime) -> datetime:
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError("Temporal memory timestamps must be timezone-aware.")
    return value.astimezone(timezone.utc)


def compute_decayed_weight(
    base_weight: float,
    observed_at: datetime,
    half_life_days: float,
    reference_time: datetime | None = None,
) -> float:
    """Exact exponential half-life decay: base * exp(-ln(2) * age_days / half_life)."""
    if not math.isfinite(base_weight) or base_weight < 0:
        raise ValueError("base_weight must be a finite, non-negative number.")
    if not math.isfinite(half_life_days) or half_life_days <= 0:
        raise ValueError("half_life_days must be a finite, positive number.")
    observed = _aware(observed_at)
    reference = _aware(reference_time or datetime.now(timezone.utc))
    age_days = max(0.0, (reference - observed).total_seconds() / 86400.0)
    return base_weight * math.exp(-math.log(2.0) * age_days / half_life_days)


def _tier_value(
    tier: str,
    selected: list[dict[str, Any]],
    reference_time: datetime,
    base_weight: float,
    half_life: float,
) -> dict[str, Any]:
    counts = Counter(str(event["event_type"]) for event in selected)
    observed_at = max(event["occurred_at"] for event in selected)
    value: dict[str, Any] = {
        "event_count": len(selected),
        "event_type_counts": dict(counts),
        "last_event_type": str(selected[-1]["event_type"]),
        "last_observed_at": observed_at.isoformat(),
        "decayed_weight": compute_decayed_weight(base_weight, observed_at, half_life, reference_time),
    }
    if tier != "long_term":
        return value

    orders = [
        event for event in selected
        if event["event_type"] == "order_placed"
    ]
    order_times = sorted(event["occurred_at"] for event in orders)
    inter_purchase_days = [
        (order_times[index] - order_times[index - 1]).total_seconds() / 86400.0
        for index in range(1, len(order_times))
    ]
    sku_counts: Counter[str] = Counter()
    category_counts: Counter[str] = Counter()
    synthetic_order_value = 0.0
    for event in orders:
        payload = event.get("payload") or {}
        synthetic_order_value += float(payload.get("synthetic_value_inr", 0) or 0)
        for item in payload.get("items", []):
            if not isinstance(item, dict):
                continue
            if item.get("sku"):
                sku_counts[str(item["sku"])] += 1
            if item.get("category"):
                category_counts[str(item["category"])] += 1
    value.update({
        "order_frequency": len(orders),
        "expected_interpurchase_interval_days": median(inter_purchase_days) if inter_purchase_days else None,
        "synthetic_order_value_sum_inr": synthetic_order_value,
        "synthetic_average_order_value_inr": (
            synthetic_order_value / len(orders) if orders else 0.0
        ),
        "sku_counts": dict(sku_counts),
        "product_category_counts": dict(category_counts),
    })
    return value


def _memory_rows(events: list[dict[str, Any]], reference_time: datetime) -> list[dict[str, Any]]:
    by_customer: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for event in events:
        if not event.get("customer_id"):
            continue
        by_customer[str(event["customer_id"])].append(event)

    rows: list[dict[str, Any]] = []
    for customer_id, customer_events in by_customer.items():
        customer_events.sort(key=lambda item: item["occurred_at"])
        for tier, (base_weight, half_life) in TIER_CONFIG.items():
            if tier == "session":
                selected = [
                    event for event in customer_events
                    if event["occurred_at"] >= reference_time - timedelta(days=1)
                ]
            elif tier == "recent":
                selected = [
                    event for event in customer_events
                    if event["occurred_at"] >= reference_time - timedelta(days=30)
                ]
            else:
                selected = customer_events
            if not selected:
                continue
            observed_at = max(event["occurred_at"] for event in selected)
            rows.append({
                "customer_id": UUID(customer_id),
                "memory_tier": tier,
                "memory_key": "event_profile",
                "memory_value": _tier_value(tier, selected, reference_time, base_weight, half_life),
                "source_event_ids": [UUID(str(event["id"])) for event in selected],
                "base_weight": base_weight,
                "decay_half_life_days": half_life,
                "observed_at": observed_at,
            })
    return rows


def materialize_temporal_memory(
    tenant_id: str,
    reference_time: datetime | None = None,
    database_url: str | None = None,
) -> int:
    """Upsert all three memory tiers under one tenant-scoped app_user transaction."""
    reference = _aware(reference_time or datetime.now(timezone.utc))
    with tenant_transaction(tenant_id, database_url) as connection:
        rows = connection.execute(
            "SELECT id, tenant_id, customer_id, event_type, occurred_at, payload "
            "FROM events WHERE tenant_id = %s AND customer_id IS NOT NULL "
            "ORDER BY customer_id, occurred_at",
            (tenant_id,),
        ).fetchall()
        for row in rows:
            if str(row["tenant_id"]) != str(tenant_id):
                raise ValueError("Cross-tenant event returned during memory materialization.")
        memory_rows = _memory_rows(rows, reference)
        for item in memory_rows:
            connection.execute(
                """
                INSERT INTO customer_memory_items
                  (tenant_id, customer_id, memory_tier, memory_key, memory_value,
                   source_event_ids, base_weight, decay_half_life_days, observed_at, expires_at, updated_at)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, NOW())
                ON CONFLICT (tenant_id, customer_id, memory_tier, memory_key)
                DO UPDATE SET memory_value = EXCLUDED.memory_value,
                  source_event_ids = EXCLUDED.source_event_ids,
                  base_weight = EXCLUDED.base_weight,
                  decay_half_life_days = EXCLUDED.decay_half_life_days,
                  observed_at = EXCLUDED.observed_at,
                  expires_at = EXCLUDED.expires_at,
                  updated_at = NOW()
                """,
                (
                    tenant_id, item["customer_id"], item["memory_tier"], item["memory_key"],
                    psycopg_json(item["memory_value"]), item["source_event_ids"],
                    item["base_weight"], item["decay_half_life_days"], item["observed_at"],
                    item["observed_at"] + timedelta(days=float(item["decay_half_life_days"]) * 6),
                ),
            )
        return len(memory_rows)


def psycopg_json(value: dict[str, Any]) -> Any:
    from psycopg.types.json import Jsonb

    return Jsonb(value)
