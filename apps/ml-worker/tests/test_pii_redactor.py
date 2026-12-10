import json

import pytest

from llm.generator import build_prompt_context
from llm.pii_redactor import assert_no_speculative_profiling, redact_pii_for_llm


def test_redacts_email_phone_name_and_address() -> None:
    raw = "Contact Asha Menon at asha@example.com or +91 98765-43210 at 42 MG Road."
    safe = redact_pii_for_llm(raw, customer_name="Asha Menon")
    assert "asha@example.com" not in safe
    assert "98765" not in safe
    assert "Asha Menon" not in safe
    assert "42 MG Road" not in safe
    assert "[EMAIL_REDACTED]" in safe
    assert "[PHONE_REDACTED]" in safe
    assert "[CUSTOMER_1]" in safe


@pytest.mark.parametrize(
    "term",
    ["anxious", "impatient", "neurotic", "impulsive", "emotional", "temperament", "personality type"],
)
def test_banned_speculative_profiling_terms_raise(term: str) -> None:
    with pytest.raises(ValueError):
        assert_no_speculative_profiling("The customer seems " + term + ".")



@pytest.mark.parametrize(
    "phone",
    ["+919876543210", "98765 43210", "09876543210"],
)
def test_redacts_common_indian_mobile_formats(phone: str) -> None:
    safe = redact_pii_for_llm("Call " + phone + " for an update.")
    assert phone not in safe
    assert "[PHONE_REDACTED]" in safe


def test_prompt_context_redacts_pii_from_evidence_fields() -> None:
    tenant_id = "20000000-0000-4000-8000-000000000001"
    customer = {
        "tenant_id": tenant_id, "display_name": "Asha Menon",
        "primary_email": "asha@example.com", "primary_phone_e164": "+919876543210",
    }
    context = build_prompt_context(
        tenant_id,
        customer,
        [{
            "tenant_id": tenant_id, "id": "30000000-0000-4000-8000-000000000001",
            "event_type": "message_received", "occurred_at": "2026-12-10T00:00:00Z",
            "summary_text": "Asha Menon wrote to asha@example.com at +919876543210 from 42 MG Road.",
        }],
        {
            "tenant_id": tenant_id, "action_type": "winback_followup",
            "title": "Follow-up for Asha Menon",
            "observed_facts": [{
                "event_id": "30000000-0000-4000-8000-000000000001",
                "fact": "Asha Menon at asha@example.com and +919876543210; 42 MG Road.",
            }],
            "inferred_signals": [{"hypothesis": "Asha Menon has a purchase interval drift.", "confidence": 0.8}],
            "unknown_gaps": ["No reply recorded for Asha Menon."],
        },
    )
    serialized = json.dumps(context)
    for secret in ["Asha Menon", "asha@example.com", "9876543210", "42 MG Road"]:
        assert secret not in serialized
