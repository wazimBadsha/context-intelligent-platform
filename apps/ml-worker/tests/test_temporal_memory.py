from datetime import datetime, timedelta, timezone

import pytest

from memory.temporal_memory import compute_decayed_weight


def test_exact_half_life_decay() -> None:
    observed = datetime(2026, 12, 1, tzinfo=timezone.utc)
    reference = observed + timedelta(days=14)
    assert compute_decayed_weight(0.8, observed, 14, reference) == pytest.approx(0.4, abs=1e-12)


def test_future_observation_does_not_gain_weight() -> None:
    reference = datetime(2026, 12, 1, tzinfo=timezone.utc)
    future = reference + timedelta(days=4)
    assert compute_decayed_weight(0.65, future, 7, reference) == pytest.approx(0.65, abs=1e-12)


@pytest.mark.parametrize("half_life", [0, -1, float("nan")])
def test_invalid_half_life_is_rejected(half_life: float) -> None:
    now = datetime.now(timezone.utc)
    with pytest.raises(ValueError):
        compute_decayed_weight(1, now, half_life, now)


def test_naive_timestamps_are_rejected() -> None:
    with pytest.raises(ValueError):
        compute_decayed_weight(1, datetime(2026, 1, 1), 30)
