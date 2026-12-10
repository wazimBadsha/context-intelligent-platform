from __future__ import annotations

import os
from datetime import datetime, timezone

import pytest

from worker import run_tenant


@pytest.fixture(scope="session")
def phase2_tenant_ids() -> list[str]:
    values = [value.strip() for value in os.environ.get("PHASE2_TENANT_IDS", "").split(",") if value.strip()]
    if len(values) != 2:
        pytest.skip("The live Phase 2 integration suite requires exactly two PHASE2_TENANT_IDS.")
    return values


@pytest.fixture(scope="session")
def phase2_reference_time() -> datetime:
    value = os.environ.get("PHASE2_AS_OF")
    if not value:
        return datetime.now(timezone.utc)
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise ValueError("PHASE2_AS_OF must include a timezone.")
    return parsed.astimezone(timezone.utc)


@pytest.fixture(scope="session")
def phase2_run_results(
    phase2_tenant_ids: list[str],
    phase2_reference_time: datetime,
) -> dict[str, dict[str, int]]:
    return {
        tenant_id: run_tenant(tenant_id, phase2_reference_time)
        for tenant_id in phase2_tenant_ids
    }
