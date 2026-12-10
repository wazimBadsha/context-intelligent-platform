import pytest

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
