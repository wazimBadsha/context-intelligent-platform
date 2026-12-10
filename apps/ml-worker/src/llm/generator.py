from __future__ import annotations

import hashlib
import json
import math
import os
from datetime import date
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from psycopg import Connection
from psycopg.types.json import Jsonb

from db import assert_tenant_record
from llm.pii_redactor import assert_no_speculative_profiling, redact_pii_for_llm


def _redact_nested(value: Any, sensitive_values: list[str]) -> Any:
    if isinstance(value, str):
        return redact_pii_for_llm(value, sensitive_values=sensitive_values)
    if isinstance(value, list):
        return [_redact_nested(item, sensitive_values) for item in value]
    if isinstance(value, dict):
        return {
            str(key): _redact_nested(item, sensitive_values)
            for key, item in value.items()
        }
    return value


def build_prompt_context(
    tenant_id: str,
    customer: dict[str, Any] | None,
    events: list[dict[str, Any]],
    recommendation: dict[str, Any],
) -> dict[str, Any]:
    """Validate every hydrated record and redact all text-bearing evidence before model use."""
    assert_tenant_record(recommendation, tenant_id)
    if customer is not None:
        assert_tenant_record(customer, tenant_id)
    sensitive_values = [
        str(customer.get("display_name") or "") if customer else "",
        str(customer.get("primary_email") or "") if customer else "",
        str(customer.get("primary_phone_e164") or "") if customer else "",
    ]
    safe_events: list[dict[str, Any]] = []
    available_event_ids: set[str] = set()
    for event in events:
        assert_tenant_record(event, tenant_id)
        available_event_ids.add(str(event["id"]))
        safe_events.append({
            "event_id": str(event["id"]),
            "event_type": str(event["event_type"]),
            "occurred_at": (
                event["occurred_at"].isoformat()
                if hasattr(event["occurred_at"], "isoformat")
                else str(event["occurred_at"])
            ),
            "summary": redact_pii_for_llm(
                str(event.get("summary_text") or ""),
                sensitive_values=sensitive_values,
            ),
        })
    observed_facts = recommendation["observed_facts"]
    for fact in observed_facts:
        event_id = str(fact.get("event_id", ""))
        if not event_id or event_id not in available_event_ids:
            raise ValueError("Recommendation evidence event is missing from tenant-owned prompt records.")
    context = {
        "tenant_id": str(tenant_id),
        "action_type": recommendation["action_type"],
        "title": redact_pii_for_llm(str(recommendation["title"]), sensitive_values=sensitive_values),
        "observed_facts": _redact_nested(recommendation["observed_facts"], sensitive_values),
        "inferred_signals": _redact_nested(recommendation["inferred_signals"], sensitive_values),
        "unknown_gaps": _redact_nested(recommendation["unknown_gaps"], sensitive_values),
        "evidence_events": safe_events,
    }
    serialized = json.dumps(context, sort_keys=True, default=str)
    assert_no_speculative_profiling(serialized)
    return context


def _fallback(context: dict[str, Any]) -> dict[str, str]:
    facts = context.get("observed_facts", [])
    fact = (
        facts[0].get("fact", "The available event history indicates an operational follow-up.")
        if facts else "The available event history indicates an operational follow-up."
    )
    assert_no_speculative_profiling(str(fact))
    return {
        "explanation": str(fact) + " This suggestion is based only on recorded events and may be incomplete.",
        "draft_message": "Hello, we are following up regarding the recent update. Please let us know if you need any assistance.",
    }


def _reserve_monthly_tokens(
    connection: Connection[Any],
    tenant_id: str,
    estimated_tokens: int,
) -> bool:
    today = date.today()
    billing_month = date(today.year, today.month, 1)
    cap = int(os.environ.get("LLM_TENANT_MONTHLY_TOKEN_CAP", "50000"))
    row = connection.execute(
        """
        INSERT INTO tenant_llm_usage (tenant_id, billing_month, used_tokens, token_cap)
        VALUES (%s, %s, %s, %s)
        ON CONFLICT (tenant_id, billing_month) DO UPDATE SET
          used_tokens = tenant_llm_usage.used_tokens + EXCLUDED.used_tokens,
          token_cap = EXCLUDED.token_cap,
          updated_at = NOW()
        WHERE tenant_llm_usage.used_tokens + EXCLUDED.used_tokens <= tenant_llm_usage.token_cap
        RETURNING used_tokens
        """,
        (tenant_id, billing_month, estimated_tokens, cap),
    ).fetchone()
    return row is not None


def _call_openai(prompt: str) -> dict[str, str]:
    key = os.environ.get("OPENAI_API_KEY")
    if not key:
        raise RuntimeError("OPENAI_API_KEY is not configured.")
    endpoint = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/") + "/chat/completions"
    body = {
        "model": os.environ.get("LLM_MODEL", "gpt-4o-mini"),
        "temperature": 0,
        "response_format": {"type": "json_object"},
        "messages": [
            {
                "role": "system",
                "content": (
                    "Write an evidence-grounded explanation and concise follow-up draft. "
                    "Use only provided facts; never infer psychology or personality. "
                    "Do not include PII. Return JSON with explanation and draft_message."
                ),
            },
            {"role": "user", "content": prompt},
        ],
    }
    request = Request(
        endpoint,
        data=json.dumps(body).encode("utf-8"),
        headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urlopen(request, timeout=20) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except (HTTPError, URLError, TimeoutError) as error:
        raise RuntimeError("Configured LLM request failed.") from error
    result = json.loads(payload["choices"][0]["message"]["content"])
    explanation = str(result.get("explanation", "")).strip()
    draft = str(result.get("draft_message", "")).strip()
    if not explanation or not draft:
        raise ValueError("LLM response is missing required explanation/draft fields.")
    assert_no_speculative_profiling(explanation + " " + draft)
    return {"explanation": explanation, "draft_message": draft}


def generate_explanation_and_followup(
    connection: Connection[Any],
    tenant_id: str,
    customer: dict[str, Any] | None,
    events: list[dict[str, Any]],
    recommendation: dict[str, Any],
) -> dict[str, str]:
    """Use tenant-specific redacted cache, monthly token cap and deterministic offline fallback."""
    context = build_prompt_context(tenant_id, customer, events, recommendation)
    prompt = json.dumps(context, sort_keys=True, separators=(",", ":"))
    cache_key = hashlib.sha256(prompt.encode("utf-8")).hexdigest()
    cached = connection.execute(
        "SELECT response_json FROM llm_prompt_cache WHERE tenant_id = %s AND cache_key = %s",
        (tenant_id, cache_key),
    ).fetchone()
    if cached:
        return dict(cached["response_json"])

    result = _fallback(context)
    api_key = os.environ.get("OPENAI_API_KEY")
    estimated_tokens = max(1, math.ceil(len(prompt) / 4) + 512)
    if api_key and _reserve_monthly_tokens(connection, tenant_id, estimated_tokens):
        try:
            result = _call_openai(prompt)
        except (RuntimeError, ValueError, KeyError, IndexError, TypeError) as error:
            # External model availability and malformed JSON must not block core workflows.
            result = _fallback(context)
    assert_no_speculative_profiling(result["explanation"] + " " + result["draft_message"])
    sensitive_values = [
        str(customer.get("display_name") or "") if customer else "",
        str(customer.get("primary_email") or "") if customer else "",
        str(customer.get("primary_phone_e164") or "") if customer else "",
    ]
    result = {
        "explanation": redact_pii_for_llm(result["explanation"], sensitive_values=sensitive_values),
        "draft_message": redact_pii_for_llm(result["draft_message"], sensitive_values=sensitive_values),
    }
    connection.execute(
        "INSERT INTO llm_prompt_cache (tenant_id, cache_key, response_json) "
        "VALUES (%s, %s, %s) ON CONFLICT (tenant_id, cache_key) DO NOTHING",
        (tenant_id, cache_key, Jsonb(result)),
    )
    return result
