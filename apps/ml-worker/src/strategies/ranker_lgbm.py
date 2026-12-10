from __future__ import annotations

from pathlib import Path
from typing import Any, Sequence

from psycopg import Connection


ACTION_FEATURES = {
    "winback_followup": 0,
    "resolve_complaint": 1,
    "quote_followup": 2,
    "cross_sell": 3,
    "stock_check": 4,
}


def _candidate_vector(candidate: dict[str, Any]) -> list[float]:
    action = str(candidate.get("action_type", ""))
    action_vector = [1.0 if ACTION_FEATURES[action] == index else 0.0 for index in range(len(ACTION_FEATURES))]
    return [
        float(candidate.get("priority_score", 0.0)),
        float(candidate.get("confidence", 0.0)),
        *action_vector,
    ]


def track_local_experiment(
    params: dict[str, Any],
    metrics: dict[str, float],
    experiment_name: str = "context-intelligence-phase2",
    tracking_uri: str | None = None,
) -> str:
    """Record model metadata and metrics in a local MLflow file store."""
    import mlflow

    uri = tracking_uri or Path("mlruns").resolve().as_uri()
    mlflow.set_tracking_uri(uri)
    mlflow.set_experiment(experiment_name)
    with mlflow.start_run() as run:
        mlflow.log_params(params)
        mlflow.log_metrics(metrics)
        return str(run.info.run_id)


def fit_priority_ranker(
    features: Sequence[Sequence[float]],
    labels: Sequence[int],
    total_orders: int,
    labeled_outcomes_count: int,
    tracking_uri: str | None = None,
) -> tuple[Any, dict[str, float]]:
    """Train a small LightGBM priority scorer only after both tenant maturity gates pass."""
    if total_orders < 2000 or labeled_outcomes_count < 500:
        raise ValueError("LightGBM requires at least 2,000 orders and 500 labeled outcomes.")
    if len(features) != len(labels) or len(labels) < 20 or len(set(labels)) < 2:
        raise ValueError("Ranker training requires aligned examples and both outcome classes.")
    from lightgbm import LGBMClassifier
    from sklearn.metrics import accuracy_score

    model = LGBMClassifier(
        n_estimators=60, max_depth=3, learning_rate=0.04,
        num_leaves=7, random_state=17, verbosity=-1,
    )
    model.fit(features, labels)
    predictions = model.predict(features)
    metrics = {"training_accuracy": float(accuracy_score(labels, predictions))}
    track_local_experiment(
        {"n_estimators": 60, "max_depth": 3, "orders": total_orders, "labeled_outcomes": labeled_outcomes_count},
        metrics,
        tracking_uri=tracking_uri,
    )
    return model, metrics


def score_mature_candidates(
    connection: Connection[Any],
    tenant_id: str,
    candidates: list[dict[str, Any]],
    total_orders: int,
    labeled_outcomes_count: int,
) -> int:
    """Train from completed intervention outcomes and attach tenant-local LGBM priority scores."""
    if total_orders < 2000 or labeled_outcomes_count < 500:
        return 0
    rows = connection.execute(
        """
        SELECT r.priority_score, r.confidence, r.action_type, o.outcome_status
        FROM recommendations r
        JOIN action_outcomes o
          ON o.tenant_id = r.tenant_id AND o.recommendation_id = r.id
        WHERE r.tenant_id = %s
          AND o.attribution_type = 'INTERVENTION'
          AND o.outcome_status IN ('CONVERTED', 'REPLIED', 'NO_RESPONSE', 'NEGATIVE')
          AND r.is_holdout = FALSE
        ORDER BY COALESCE(o.measured_at, r.created_at)
        """,
        (tenant_id,),
    ).fetchall()
    features: list[list[float]] = []
    labels: list[int] = []
    for row in rows:
        action = str(row["action_type"])
        if action not in ACTION_FEATURES:
            continue
        features.append(_candidate_vector({
            "action_type": action,
            "priority_score": float(row["priority_score"]),
            "confidence": float(row["confidence"]),
        }))
        labels.append(1 if row["outcome_status"] in {"CONVERTED", "REPLIED"} else 0)
    if len(features) < 20 or len(set(labels)) < 2:
        return 0

    model, _metrics = fit_priority_ranker(
        features, labels, total_orders, labeled_outcomes_count,
    )
    scored = 0
    for candidate in candidates:
        action = str(candidate.get("action_type", ""))
        if action in {"resolve_complaint", "stock_check", "quote_followup", "winback_followup"}:
            continue
        vector = _candidate_vector(candidate)
        probabilities = model.predict_proba([vector])[0]
        candidate["priority_score"] = float(probabilities[1])
        candidate["ranker_scored"] = True
        scored += 1
    return scored
