from __future__ import annotations

import argparse
import json
import os
from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import UUID, uuid5

import psycopg
from psycopg.types.json import Jsonb

NAMESPACE = UUID("4f8d6f24-4d1e-4c7c-9b6a-58c7f4af9e10")
SCENARIOS = {
    "lapsed_high_value_repeat": range(0, 20),
    "unresolved_whatsapp_complaint": range(20, 35),
    "unanswered_email_quote": range(35, 50),
    "complementary_cross_sell": range(50, 70),
    "normal_active_control": range(70, 99),
    "revoked_consent_control": range(99, 100),
}
NAMES = [
    "Aarav Mehta", "Diya Nair", "Kabir Shah", "Anaya Iyer", "Ishaan Rao",
    "Mira Menon", "Arjun Pillai", "Sana Khan", "Reyansh Das", "Tara Joseph",
    "Neil Mathew", "Aditi Kulkarni", "Vivaan Reddy", "Myra Kapoor", "Devika Paul",
]


def stable_id(tenant_id: str, label: str) -> UUID:
    return uuid5(UUID(str(tenant_id)), label)


def _insert_event(
    connection: psycopg.Connection[Any],
    tenant_id: str,
    customer_id: UUID | None,
    source_system: str,
    event_type: str,
    event_key: str,
    occurred_at: datetime,
    payload: dict[str, Any],
    summary_text: str,
) -> None:
    event_id = stable_id(tenant_id, "event:" + event_key)
    connection.execute(
        """
        INSERT INTO events
          (id, tenant_id, customer_id, source_system, source_event_id, event_type,
           occurred_at, payload, summary_text)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
        ON CONFLICT (tenant_id, source_system, source_event_id)
        DO UPDATE SET customer_id = EXCLUDED.customer_id,
          event_type = EXCLUDED.event_type, occurred_at = EXCLUDED.occurred_at,
          payload = EXCLUDED.payload, summary_text = EXCLUDED.summary_text
        """,
        (
            event_id, tenant_id, customer_id, source_system, event_key, event_type,
            occurred_at, Jsonb({**payload, "synthetic": True}), summary_text,
        ),
    )


def seed_tenant(
    tenant_id: str,
    reference_time: datetime,
    customers_per_tenant: int = 100,
    database_url: str | None = None,
) -> dict[str, int]:
    """Idempotently seed one isolated tenant using only app_user + transaction-local RLS."""
    if customers_per_tenant < 100:
        raise ValueError("customers_per_tenant must be at least 100 to cover all scenarios.")
    url = database_url or os.environ.get("APP_DATABASE_URL")
    if not url:
        raise RuntimeError("APP_DATABASE_URL is required; seed script must not use an admin URL.")
    counts = {"customers": 0, "events": 0}
    namespace = UUID(str(tenant_id))
    with psycopg.connect(url) as connection:
        role = connection.execute(
            "SELECT current_user AS role, COALESCE(rolsuper, false) AS is_superuser "
            "FROM pg_roles WHERE rolname = current_user"
        ).fetchone()
        if not role or role[0] != "app_user" or role[1]:
            raise RuntimeError("Synthetic seed must connect as non-superuser app_user.")
        with connection.transaction():
            connection.execute(
                "SELECT set_config('app.current_tenant_id', %s, true)", (tenant_id,)
            )
            visible = connection.execute(
                "SELECT id FROM tenants WHERE id = %s", (tenant_id,)
            ).fetchone()
            if not visible:
                raise ValueError("Tenant must be provisioned before seeding by a scoped control-plane migration.")
            for index in range(customers_per_tenant):
                customer_id = uuid5(namespace, "customer:" + str(index))
                scenario = next(
                    (name for name, indices in SCENARIOS.items() if index in indices),
                    "normal_active_control",
                )
                consent = "REVOKED" if scenario == "revoked_consent_control" else "GRANTED"
                display_name = NAMES[index % len(NAMES)] + " " + str(index + 1)
                email = "synthetic." + str(index + 1) + "@" + str(tenant_id[-4:]) + ".example.invalid"
                phone = "+919900" + str(int(tenant_id[-2:]) * 10000 + index).zfill(6)
                connection.execute(
                    """
                    INSERT INTO customers
                      (id, tenant_id, display_name, primary_email, primary_phone_e164,
                       consent_status, metadata)
                    VALUES (%s, %s, %s, %s, %s, %s, %s)
                    ON CONFLICT (id) DO UPDATE SET
                      display_name = EXCLUDED.display_name,
                      primary_email = EXCLUDED.primary_email,
                      primary_phone_e164 = EXCLUDED.primary_phone_e164,
                      consent_status = EXCLUDED.consent_status,
                      metadata = EXCLUDED.metadata,
                      updated_at = NOW()
                    """,
                    (
                        customer_id, tenant_id, display_name, email, phone, consent,
                        Jsonb({"synthetic": True, "scenario": scenario, "seed_version": 1}),
                    ),
                )
                counts["customers"] += 1

                if scenario == "lapsed_high_value_repeat":
                    offsets = [160, 130, 100, 70]
                elif scenario == "unresolved_whatsapp_complaint":
                    offsets = [40, 25, 10]
                elif scenario == "unanswered_email_quote":
                    offsets = [60, 40, 20]
                elif scenario == "complementary_cross_sell":
                    offsets = [70 - (order_no * 7) for order_no in range(10)]
                else:
                    offsets = [65, 45, 25, 5]

                for order_no, days_ago in enumerate(offsets):
                    order_at = reference_time - timedelta(days=days_ago, hours=(index % 5))
                    if scenario == "complementary_cross_sell":
                        items = [{"sku": "coffee_beans_500g", "category": "beverages"}]
                    elif scenario == "unanswered_email_quote" and index < 40 and order_no == 0:
                        items = [
                            {"sku": "coffee_beans_500g", "category": "beverages"},
                            {"sku": "paper_filter_100", "category": "accessories"},
                        ]
                    else:
                        items = [{"sku": "daily_essentials_" + str(index % 6), "category": "essentials"}]
                    _insert_event(
                        connection, tenant_id, customer_id, "shopify", "order_placed",
                        "order-" + str(index) + "-" + str(order_no), order_at,
                        {
                            "order_id": "SYN-" + str(index) + "-" + str(order_no),
                            "items": items,
                            "synthetic_value_inr": 450 + ((index * 17 + order_no * 31) % 1250),
                            "scenario": scenario,
                        },
                        "Synthetic order placed with item-level event provenance.",
                    )

                if scenario == "unresolved_whatsapp_complaint":
                    delivered_at = reference_time - timedelta(days=8)
                    expected_at = reference_time - timedelta(days=10)
                    _insert_event(
                        connection, tenant_id, customer_id, "shopify", "order_delivered",
                        "delivery-late-" + str(index), delivered_at,
                        {
                            "expected_delivery_at": expected_at.isoformat(),
                            "sla_breached": True,
                            "delivery_status": "late",
                            "scenario": scenario,
                        },
                        "Synthetic delivery arrived after the committed SLA.",
                    )
                    complaint_at = reference_time - timedelta(days=4)
                    _insert_event(
                        connection, tenant_id, customer_id, "whatsapp", "message_received",
                        "whatsapp-message-" + str(index), complaint_at,
                        {
                            "channel": "whatsapp",
                            "thread_id": "wa-thread-" + str(index),
                            "message_kind": "delivery_complaint",
                            "status": "unresolved",
                            "scenario": scenario,
                        },
                        "Synthetic WhatsApp message reports a late delivery; no response is recorded.",
                    )
                    _insert_event(
                        connection, tenant_id, customer_id, "whatsapp", "complaint_opened",
                        "complaint-" + str(index), complaint_at,
                        {
                            "channel": "whatsapp",
                            "status": "open",
                            "delivery_sla_breached": True,
                            "scenario": scenario,
                        },
                        "Synthetic delivery complaint remains unresolved.",
                    )

                if scenario == "unanswered_email_quote":
                    quote_at = reference_time - timedelta(days=5, hours=index % 7)
                    _insert_event(
                        connection, tenant_id, customer_id, "gmail", "quote_sent",
                        "quote-" + str(index), quote_at,
                        {
                            "channel": "email",
                            "quote_type": "bulk_service",
                            "quote_reference": "SYN-QUOTE-" + str(index),
                            "responded": False,
                            "scenario": scenario,
                        },
                        "Synthetic bulk/service quote sent; no reply recorded after more than 72 hours.",
                    )

                if scenario == "normal_active_control" and index < 73:
                    _insert_event(
                        connection, tenant_id, customer_id, "instagram", "message_received",
                        "active-session-message-" + str(index), reference_time - timedelta(hours=2),
                        {
                            "channel": "instagram",
                            "message_kind": "product_question",
                            "status": "answered",
                            "scenario": scenario,
                        },
                        "Synthetic routine product question with no open complaint or outreach need.",
                    )

            inventory = [
                ("coffee_beans_500g", 4, 18),
                ("paper_filter_100", 8, 25),
                ("tea_sampler", 5, 12),
                ("shipping_box_large", 40, 30),
            ]
            for sku, stock, reorder_point in inventory:
                _insert_event(
                    connection, tenant_id, None, "shopify", "inventory_updated",
                    "inventory-" + sku, reference_time - timedelta(hours=2),
                    {
                        "sku": sku,
                        "current_stock": stock,
                        "reorder_point": reorder_point,
                        "stock_below_threshold": stock <= reorder_point,
                    },
                    "Synthetic inventory level updated for SKU " + sku + ".",
                )
            counts["events"] = int(connection.execute(
                "SELECT COUNT(*) FROM events WHERE tenant_id = %s", (tenant_id,)
            ).fetchone()[0])
    return counts


def seed_dataset(
    tenant_ids: list[str],
    reference_time: datetime | None = None,
    customers_per_tenant: int = 100,
    database_url: str | None = None,
) -> dict[str, dict[str, int]]:
    if len(tenant_ids) != 2 or len(set(tenant_ids)) != 2:
        raise ValueError("Exactly two distinct tenant IDs are required for the multi-tenant fixture.")
    reference = reference_time or datetime.now(timezone.utc)
    if reference.tzinfo is None or reference.utcoffset() is None:
        raise ValueError("reference_time must be timezone-aware.")
    return {
        tenant_id: seed_tenant(
            tenant_id, reference.astimezone(timezone.utc), customers_per_tenant, database_url
        )
        for tenant_id in tenant_ids
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Seed a reproducible, synthetic two-tenant e-commerce event dataset.")
    parser.add_argument("--tenant-ids", default=os.environ.get("PHASE2_TENANT_IDS", ""))
    parser.add_argument("--customers-per-tenant", type=int, default=100)
    parser.add_argument("--as-of", default=os.environ.get("PHASE2_AS_OF", ""))
    args = parser.parse_args()
    tenant_ids = [value.strip() for value in args.tenant_ids.split(",") if value.strip()]
    if args.as_of:
        reference = datetime.fromisoformat(args.as_of.replace("Z", "+00:00"))
    else:
        reference = datetime.now(timezone.utc)
    result = seed_dataset(tenant_ids, reference, args.customers_per_tenant)
    print(json.dumps({"synthetic_only": True, "tenants": result}, indent=2, default=str))


if __name__ == "__main__":
    main()
