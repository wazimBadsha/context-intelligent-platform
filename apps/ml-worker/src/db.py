from __future__ import annotations

import os
from contextlib import contextmanager
from typing import Any, Iterator, Mapping
from uuid import UUID

import psycopg
from psycopg.rows import dict_row


def assert_tenant_record(record: Mapping[str, Any], tenant_id: str) -> None:
    """Reject any hydrated prompt/memory record not owned by the active tenant."""
    value = record.get("tenant_id")
    if value is None or str(value) != str(tenant_id):
        raise ValueError("Tenant ownership assertion failed for hydrated record.")


@contextmanager
def tenant_transaction(
    tenant_id: str,
    database_url: str | None = None,
) -> Iterator[psycopg.Connection[Any]]:
    """Open a non-superuser app_user transaction with a transaction-local RLS scope."""
    UUID(str(tenant_id))
    url = database_url or os.environ.get("APP_DATABASE_URL")
    if not url:
        raise RuntimeError("APP_DATABASE_URL is required; workers must never use an admin database URL.")

    connection = psycopg.connect(url, row_factory=dict_row)
    try:
        role = connection.execute(
            "SELECT current_user AS role, COALESCE(rolsuper, false) AS is_superuser "
            "FROM pg_roles WHERE rolname = current_user"
        ).fetchone()
        if not role or role["role"] != "app_user" or role["is_superuser"]:
            raise RuntimeError("Unsafe database role: the ML worker must connect as non-superuser app_user.")
        # End the role-verification transaction. The following context now owns a
        # top-level transaction, so COMMIT persists work and SET LOCAL resets after it.
        connection.commit()
        with connection.transaction():
            connection.execute(
                "SELECT set_config('app.current_tenant_id', %s, true)",
                (str(tenant_id),),
            )
            yield connection
    finally:
        connection.close()
