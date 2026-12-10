import pytest

from router.strategy_router import DecisionRequest, DecisionTier, StrategyRouter, TenantMaturityProfile
from strategies.ranker_lgbm import fit_priority_ranker


def request(decision_type: str, orders: int, outcomes: int, risk: str = "low") -> DecisionRequest:
    profile = TenantMaturityProfile("tenant", 100, orders, outcomes)
    return DecisionRequest("tenant", decision_type, risk, profile)


def test_cold_start_uses_rules_and_stats() -> None:
    assert StrategyRouter().select_tier(request("customer_followup", 45, 0)) == DecisionTier.RULES_AND_STATS


def test_cross_sell_uses_classical_similarity_after_200_orders() -> None:
    assert StrategyRouter().select_tier(request("cross_sell", 200, 0)) == DecisionTier.CLASSICAL_RECOMMENDER
    assert StrategyRouter().select_tier(request("cross_sell", 199, 500)) == DecisionTier.RULES_AND_STATS


def test_mature_tenant_uses_lightgbm_for_general_followup() -> None:
    assert StrategyRouter().select_tier(request("customer_followup", 2000, 500)) == DecisionTier.LEARNED_RANKER


@pytest.mark.parametrize("decision_type", ["complaint_triage", "stock_check", "overdue_quote", "interval_drift"])
def test_deterministic_triggers_always_use_rules(decision_type: str) -> None:
    assert StrategyRouter().select_tier(request(decision_type, 5000, 900)) == DecisionTier.RULES_AND_STATS


def test_high_risk_always_uses_rules_even_for_mature_tenant() -> None:
    assert StrategyRouter().select_tier(request("cross_sell", 5000, 900, risk="high")) == DecisionTier.RULES_AND_STATS


def test_lightgbm_training_is_blocked_below_both_maturity_thresholds() -> None:
    with pytest.raises(ValueError, match="2,000 orders and 500 labeled outcomes"):
        fit_priority_ranker([[0.1, 0.2]] * 20, [0, 1] * 10, total_orders=1999, labeled_outcomes_count=500)


def test_lightgbm_fits_and_records_a_local_mlflow_run(tmp_path) -> None:
    model, metrics = fit_priority_ranker(
        [[float(index % 2), float(index) / 20.0] for index in range(40)],
        [index % 2 for index in range(40)],
        total_orders=2000,
        labeled_outcomes_count=500,
        tracking_uri=tmp_path.as_uri(),
    )
    assert len(model.predict_proba([[0.0, 0.25]])) == 1
    assert "training_accuracy" in metrics
