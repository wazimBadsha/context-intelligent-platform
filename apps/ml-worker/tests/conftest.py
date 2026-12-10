from __future__ import annotations

import os
import pytest

from worker import run_tenant


@pytest.fixture(scope="session")
def phase2_tenant_ids() -> list[str]:
    values = [value.strip() for value in os.environ.get("PHASE2_TENANT_IDS", "").split(",") if value.strip()]
    if len(values) != 2:
        pytest.skip("The live Phase 2 integration suite requires exactly two PHASE2_TENANT_IDS.")
    return values


@pytest.fixture(scope="session")
def phase2_run_results(phase2_tenant_ids: list[str]) -> dict[str, dict[str, int]]:
    return {tenant_id: run_tenant(tenant_id) for tenant_id in phase2_tenant_ids}
