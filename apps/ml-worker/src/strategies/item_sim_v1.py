from __future__ import annotations

from collections import Counter, defaultdict
from itertools import combinations
from typing import Any

from psycopg import Connection


def generate_item_similarity_candidates(
    connection: Connection[Any],
    tenant_id: str,
    minimum_pair_count: int = 3,
) -> list[dict[str, Any]]:
    """Find co-occurring SKU pairs, then suggest the absent complement to opted-in buyers."""
    events = connection.execute(
        "SELECT id, tenant_id, customer_id, payload FROM events "
        "WHERE tenant_id = %s AND event_type = 'order_placed' AND customer_id IS NOT NULL",
        (tenant_id,),
    ).fetchall()
    pair_counts: Counter[tuple[str, str]] = Counter()
    customer_skus: dict[str, set[str]] = defaultdict(set)
    customer_events: dict[str, list[str]] = defaultdict(list)
    sku_customers: dict[str, set[str]] = defaultdict(set)
    for event in events:
        if str(event["tenant_id"]) != str(tenant_id):
            raise ValueError("Cross-tenant order returned during item similarity.")
        customer_id = str(event["customer_id"])
        payload = event["payload"] or {}
        skus = sorted({
            str(item.get("sku")) for item in payload.get("items", [])
            if isinstance(item, dict) and item.get("sku")
        })
        for sku in skus:
            customer_skus[customer_id].add(sku)
            sku_customers[sku].add(customer_id)
        customer_events[customer_id].append(str(event["id"]))
        for pair in combinations(skus, 2):
            pair_counts[pair] += 1

    complements: dict[str, list[tuple[str, int]]] = defaultdict(list)
    for (left, right), count in pair_counts.items():
        if count >= minimum_pair_count:
            complements[left].append((right, count))
            complements[right].append((left, count))

    customers = connection.execute(
        "SELECT id, tenant_id, consent_status FROM customers WHERE tenant_id = %s",
        (tenant_id,),
    ).fetchall()
    candidates: list[dict[str, Any]] = []
    for customer in customers:
        if str(customer["tenant_id"]) != str(tenant_id):
            raise ValueError("Cross-tenant customer returned during item similarity.")
        if customer["consent_status"] != "GRANTED":
            continue
        customer_id = str(customer["id"])
        owned = customer_skus.get(customer_id, set())
        for anchor in sorted(owned):
            options = sorted(complements.get(anchor, []), key=lambda item: (-item[1], item[0]))
            for complement, support in options[:1]:
                if complement in owned:
                    continue
                event_ids = customer_events.get(customer_id, [])
                if not event_ids:
                    continue
                candidates.append({
                    "tenant_id": str(tenant_id), "customer_id": customer_id,
                    "customer_feature": None, "event_ids": event_ids,
                    "evidence_event_ids": event_ids[-3:],
                    "action_type": "cross_sell", "strategy_used": "classical_item_sim_v1",
                    "priority_score": min(0.85, 0.35 + support / 100.0), "confidence": 0.72,
                    "title": "Review complementary product opportunity",
                    "decision_type": "cross_sell", "risk_level": "low", "channel": "email",
                    "observed_detail": "Historical baskets show item co-occurrence support for " + anchor + " and " + complement + ".",
                    "metric_name": "item_pair_cooccurrence_count", "metric_value": support,
                    "anchor_sku": anchor, "recommended_sku": complement,
                })
                break
    return candidates
