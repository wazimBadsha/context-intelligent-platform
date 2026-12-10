from __future__ import annotations

import re
from collections.abc import Iterable

EMAIL_RE = re.compile(r"\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b", re.IGNORECASE)
PHONE_RE = re.compile(r"(?<!\w)(?:\+\d{1,3}[\s.-]?)?(?:\(?\d{2,5}\)?[\s.-]?)?\d{3,5}[\s.-]?\d{4}(?!\w)")
INDIA_PHONE_RE = re.compile(r"(?<!\w)(?:\+91|91|0)?[\s.-]?[6-9]\d{4}[\s.-]?\d{5}(?!\w)")
ADDRESS_RE = re.compile(r"\b\d{1,5}\s+(?:[A-Za-z][A-Za-z.'-]*\s+){0,5}(?:road|rd|street|st|lane|ln|avenue|ave|nagar|layout)\b", re.IGNORECASE)
BANNED_PROFILING_TERMS = ("anxious", "impatient", "neurotic", "impulsive", "emotional", "temperament", "personality type")


def redact_pii_for_llm(text: str, customer_name: str | None = None, sensitive_values: Iterable[str] | None = None) -> str:
    """Replace contact PII, addresses and supplied identity strings before model use."""
    if not isinstance(text, str):
        raise TypeError("LLM text must be a string.")
    redacted = EMAIL_RE.sub("[EMAIL_REDACTED]", text)
    redacted = INDIA_PHONE_RE.sub("[PHONE_REDACTED]", redacted)
    redacted = PHONE_RE.sub("[PHONE_REDACTED]", redacted)
    redacted = ADDRESS_RE.sub("[ADDRESS_REDACTED]", redacted)
    values = list(sensitive_values or [])
    if customer_name and customer_name.strip():
        values.append(customer_name.strip())
    for value in sorted({item.strip() for item in values if item and item.strip()}, key=len, reverse=True):
        redacted = re.sub(re.escape(value), "[CUSTOMER_1]", redacted, flags=re.IGNORECASE)
    return redacted


def assert_no_speculative_profiling(text: str) -> None:
    """Reject banned psychological or personality language in model inputs and outputs."""
    lowered = text.casefold()
    for term in BANNED_PROFILING_TERMS:
        if re.search(r"\b" + re.escape(term) + r"\b", lowered):
            raise ValueError("Speculative personality profiling term blocked: " + term)
