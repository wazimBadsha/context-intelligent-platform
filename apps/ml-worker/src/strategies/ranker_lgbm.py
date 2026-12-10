from __future__ import annotations

from pathlib import Path
from typing import Any, Sequence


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
    """Train a small LightGBM classifier only after both maturity gates are met."""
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
