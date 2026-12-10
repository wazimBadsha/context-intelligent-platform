from __future__ import annotations

from dataclasses import dataclass
from enum import Enum


class DecisionTier(str, Enum):
    RULES_AND_STATS = "rules_and_stats_v1"
    CLASSICAL_RECOMMENDER = "classical_item_sim_v1"
    LEARNED_RANKER = "lgbm_ranker_v1"


@dataclass(frozen=True)
class TenantMaturityProfile:
    tenant_id: str
    total_customers: int
    total_orders: int
    labeled_outcomes_count: int
    has_unstructured_messages: bool = False


@dataclass(frozen=True)
class DecisionRequest:
    tenant_id: str
    decision_type: str
    risk_level: str
    maturity: TenantMaturityProfile


class StrategyRouter:
    """Route only to a strategy whose minimum maturity and risk gates are met."""

    DETERMINISTIC_DECISIONS = {
        "complaint_triage", "stock_check", "overdue_quote", "interval_drift",
    }

    def select_tier(self, request: DecisionRequest) -> DecisionTier:
        decision_type = request.decision_type.strip().lower()
        risk_level = request.risk_level.strip().lower()
        if decision_type in self.DETERMINISTIC_DECISIONS or risk_level == "high":
            return DecisionTier.RULES_AND_STATS

        if (
            request.maturity.labeled_outcomes_count >= 500
            and request.maturity.total_orders >= 2000
        ):
            return DecisionTier.LEARNED_RANKER

        if decision_type == "cross_sell" and request.maturity.total_orders >= 200:
            return DecisionTier.CLASSICAL_RECOMMENDER

        return DecisionTier.RULES_AND_STATS
