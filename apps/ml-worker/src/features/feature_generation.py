from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

import pandas as pd
from psycopg import Connection


def _as_datetime(value: Any) -> datetime | None:
    if value is None:
        return None
    parsed = pd.to_datetime(value, utc=True, errors="coerce")
    if pd.isna(parsed):
        return None
    return parsed.to_pydatetime()


def generate_customer_features(
    connection: Connection[Any],
    tenant_id: str,
    reference_time: datetime | None = None,
) -> pd.DataFrame:
    """Compute tenant-scoped RFM, cadence drift, SLA, complaint and quote features."""
    reference = reference_time or datetime.now(timezone.utc)
    if reference.tzinfo is None or reference.utcoffset() is None:
        raise ValueError("Feature reference_time must be timezone-aware.")
    reference = reference.astimezone(timezone.utc)
    customers = connection.execute(
        "SELECT id, tenant_id, consent_status FROM customers WHERE tenant_id = %s ORDER BY id",
        (tenant_id,),
    ).fetchall()
    event_rows = connection.execute(
        "SELECT id, tenant_id, customer_id, event_type, occurred_at, payload "
        "FROM events WHERE tenant_id = %s ORDER BY occurred_at",
        (tenant_id,),
    ).fetchall()
    for record in [*customers, *event_rows]:
        if str(record["tenant_id"]) != str(tenant_id):
            raise ValueError("Cross-tenant row returned while generating features.")

    by_customer: dict[str, list[dict[str, Any]]] = {}
    for event in event_rows:
        if event["customer_id"] is not None:
            by_customer.setdefault(str(event["customer_id"]), []).append(event)

    rows: list[dict[str, Any]] = []
    for customer in customers:
        customer_id = str(customer["id"])
        customer_events = by_customer.get(customer_id, [])
        orders = sorted(
            [event for event in customer_events if event["event_type"] == "order_placed"],
            key=lambda event: event["occurred_at"],
        )
        valid_order_times = [
            value for value in (_as_datetime(event["occurred_at"]) for event in orders)
            if value is not None
        ]
        gaps = [
            (valid_order_times[index] - valid_order_times[index - 1]).total_seconds() / 86400.0
            for index in range(1, len(valid_order_times))
        ]
        expected_interval = float(pd.Series(gaps).median()) if gaps else None
        last_order = max(valid_order_times) if valid_order_times else None
        recency_days = (reference - last_order).total_seconds() / 86400.0 if last_order else None
        interval_drift = (
            recency_days / expected_interval
            if recency_days is not None and expected_interval and expected_interval > 0
            else None
        )
        synthetic_values = [
            float((event.get("payload") or {}).get("synthetic_value_inr", 0) or 0)
            for event in orders
        ]
        monetary_sum = sum(synthetic_values)
        delivery_events = [event for event in customer_events if event["event_type"] == "order_delivered"]
        sla_breach_ids: list[str] = []
        for event in delivery_events:
            payload = event.get("payload") or {}
            expected = _as_datetime(payload.get("expected_delivery_at"))
            actual = _as_datetime(event["occurred_at"])
            if expected and actual and actual > expected:
                sla_breach_ids.append(str(event["id"]))

        complaints = [
            event for event in customer_events
            if event["event_type"] == "complaint_opened"
            and str((event.get("payload") or {}).get("status", "open")).lower() == "open"
        ]
        received_messages = [
            event for event in customer_events if event["event_type"] == "message_received"
        ]
        unanswered_quotes = [
            event for event in customer_events
            if event["event_type"] == "quote_sent"
            and not bool((event.get("payload") or {}).get("responded", False))
        ]
        quote_ages: list[tuple[float, str]] = []
        for event in unanswered_quotes:
            quote_time = _as_datetime(event["occurred_at"])
            if quote_time is None:
                continue
            age_hours = max(0.0, (reference - quote_time).total_seconds() / 3600.0)
            quote_ages.append((age_hours, str(event["id"])))
        overdue_quote_ids = [event_id for age, event_id in quote_ages if age > 72.0]
        rows.append({
            "tenant_id": str(tenant_id),
            "customer_id": customer_id,
            "consent_status": str(customer["consent_status"]),
            "recency_days": recency_days,
            "frequency": len(orders),
            "monetary_value_sum_synthetic": monetary_sum,
            "monetary_value_average_synthetic": monetary_sum / len(orders) if orders else 0.0,
            "expected_interpurchase_interval_days": expected_interval,
            "interval_drift_ratio": interval_drift,
            "delivery_sla_breach": bool(sla_breach_ids),
            "delivery_sla_breach_count": len(sla_breach_ids),
            "delivery_sla_breach_event_ids": sla_breach_ids,
            "open_complaint": bool(complaints),
            "open_complaint_event_ids": [str(event["id"]) for event in complaints],
            "message_received_event_ids": [str(event["id"]) for event in received_messages],
            "unanswered_quote_age_hours": max((age for age, _ in quote_ages), default=None),
            "unanswered_quote_event_ids": overdue_quote_ids,
            "event_ids": [str(event["id"]) for event in customer_events],
            "normal_active_control": (
                recency_days is not None and recency_days < 14
                and (interval_drift is None or interval_drift <= 1.5)
                and not complaints and not overdue_quote_ids
            ),
        })
    return pd.DataFrame(rows)


def generate_sku_features(connection: Connection[Any], tenant_id: str) -> pd.DataFrame:
    rows = connection.execute(
        "SELECT id, tenant_id, occurred_at, payload FROM events "
        "WHERE tenant_id = %s AND event_type = 'inventory_updated' ORDER BY occurred_at",
        (tenant_id,),
    ).fetchall()
    result: dict[str, dict[str, Any]] = {}
    for event in rows:
        if str(event["tenant_id"]) != str(tenant_id):
            raise ValueError("Cross-tenant inventory row returned while generating SKU features.")
        payload = event["payload"] or {}
        sku = str(payload.get("sku", "")).strip()
        if not sku:
            continue
        stock = int(payload.get("current_stock", 0))
        threshold = int(payload.get("reorder_point", 0))
        result[sku] = {
            "tenant_id": str(tenant_id),
            "sku": sku,
            "current_stock": stock,
            "reorder_point": threshold,
            "stock_below_threshold": stock <= threshold,
            "event_id": str(event["id"]),
            "occurred_at": event["occurred_at"],
        }
    return pd.DataFrame(list(result.values()))
