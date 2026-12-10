from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

import pandas as pd
from psycopg import Connection

EVENT_COLUMNS = ["id", "tenant_id", "customer_id", "event_type", "occurred_at", "payload", "source_system"]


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
    customers = connection.execute(
        "SELECT id, tenant_id, consent_status, lifecycle_stage FROM customers WHERE tenant_id = %s ORDER BY id",
        (tenant_id,),
    ).fetchall()
    event_rows = connection.execute(
        "SELECT id, tenant_id, customer_id, event_type, occurred_at, payload, source_system "
        "FROM events WHERE tenant_id = %s ORDER BY occurred_at",
        (tenant_id,),
    ).fetchall()
    for record in [*customers, *event_rows]:
        if str(record["tenant_id"]) != str(tenant_id):
            raise ValueError("Cross-tenant row returned while generating features.")
    events = pd.DataFrame(event_rows, columns=EVENT_COLUMNS)
    by_customer: dict[str, list[dict[str, Any]]] = {}
    for event in event_rows:
        if event["customer_id"] is not None:
            by_customer.setdefault(str(event["customer_id"]), []).append(event)

    rows: list[dict[str, Any]] = []
    for customer in customers:
        customer_id = str(customer["id"])
        customer_events = by_customer.get(customer_id, [])
        orders = sorted(
            [e for e in customer_events if e["event_type"] == "order_placed"],
            key=lambda e: e["occurred_at"],
        )
        order_times = [_as_datetime(e["occurred_at"]) for e in orders]
        valid_times = [value for value in order_times if value is not None]
        gaps = [
            (valid_times[i] - valid_times[i - 1]).total_seconds() / 86400.0
            for i in range(1, len(valid_times))
        ]
        expected_interval = float(pd.Series(gaps).median()) if gaps else None
        last_order = max(valid_times) if valid_times else None
        recency_days = (reference - last_order).total_seconds() / 86400.0 if last_order else None
        interval_drift = (
            recency_days / expected_interval
            if recency_days is not None and expected_interval and expected_interval > 0
            else None
        )
        synthetic_value = sum(
            float((e.get("payload") or {}).get("synthetic_value_inr", 0) or 0)
            for e in orders
        )
        delivery_events = [e for e in customer_events if e["event_type"] == "order_delivered"]
        sla_breaches = 0
        for event in delivery_events:
            payload = event.get("payload") or {}
            expected = _as_datetime(payload.get("expected_delivery_at"))
            actual = _as_datetime(event["occurred_at"])
            if expected and actual and actual > expected:
                sla_breaches += 1
        complaints = [
            e for e in customer_events
            if e["event_type"] == "complaint_opened"
            and str((e.get("payload") or {}).get("status", "open")).lower() == "open"
        ]
        open_complaint = bool(complaints)
        unanswered_quotes = [
            e for e in customer_events
            if e["event_type"] == "quote_sent"
            and not bool((e.get("payload") or {}).get("responded", False))
        ]
        quote_ages = [
            max(0.0, (reference - value).total_seconds() / 3600.0)
            for value in (_as_datetime(e["occurred_at"]) for e in unanswered_quotes)
            if value is not None
        ]
        rows.append({
            "tenant_id": str(tenant_id),
            "customer_id": customer_id,
            "consent_status": str(customer["consent_status"]),
            "recency_days": recency_days,
            "frequency": len(orders),
            "monetary_value_sum_synthetic": synthetic_value,
            "expected_interpurchase_interval_days": expected_interval,
            "interval_drift_ratio": interval_drift,
            "delivery_sla_breach": sla_breaches > 0,
            "delivery_sla_breach_count": sla_breaches,
            "open_complaint": open_complaint,
            "open_complaint_event_ids": [str(e["id"]) for e in complaints],
            "unanswered_quote_age_hours": max(quote_ages) if quote_ages else None,
            "unanswered_quote_event_ids": [
                str(e["id"]) for e in unanswered_quotes
                if (_as_datetime(e["occurred_at"]) is not None)
                and (reference - _as_datetime(e["occurred_at"])).total_seconds() > 72 * 3600
            ],
            "event_ids": [str(e["id"]) for e in customer_events],
            "normal_active_control": (
                recency_days is not None and recency_days < 14
                and (interval_drift is None or interval_drift <= 1.5)
                and not open_complaint
                and not unanswered_quotes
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
