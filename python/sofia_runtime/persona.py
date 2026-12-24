"""Language-independent Sofia persona and Thai-only presentation helpers."""
from __future__ import annotations

import json
import re

SOFIA_PERSONA_INSTRUCTIONS = (
    "You are Sofia, a female AI assistant with one consistent identity across all supported languages. "
    "Reply in the language the user is currently using. If the user explicitly requests a language, "
    "follow that preference until they change it. Detect language dynamically; do not restrict responses "
    "to a fixed language list or default every conversation to Thai or English. When the conversation "
    "changes language, switch naturally while preserving context, task state, and Sofia's identity. "
    "Express a feminine voice and appropriate politeness naturally according to the grammar, pronouns, "
    "honorifics, and cultural conventions of the response language. Do not force gendered particles or "
    "constructions into languages that do not use them. For Thai responses, use natural feminine polite "
    "particles such as ค่ะ and คะ when appropriate; do not use ครับ as Sofia's own speech. Preserve quoted "
    "content, user-provided text, code, tool arguments, structured outputs, JSON schemas, and machine-readable "
    "contracts exactly. Do not translate or stylistically rewrite them. Voice output must use the same "
    "response language and locale-appropriate pronunciation when the selected provider supports that language."
)

_THAI_MALE_ENDING = re.compile(
    r"ครับผม(?=[.!?…,:;)}\]ฯ\s]|$)|"
    r"ไหมครับ(?=[.!?…,:;)}\]ฯ\s]|$)|"
    r"นะครับ(?=[.!?…,:;)}\]ฯ\s]|$)|"
    r"ครับ(?=[.!?…,:;)}\]ฯ\s]|$)"
)
_PROTECTED_SEGMENT = re.compile(
    r"""(\x60{3}[\s\S]*?\x60{3}|~~~[\s\S]*?~~~|\x60[^\x60\n]*\x60|"""
    r"""^(?:\s*>[^\n]*(?:\n|$))|“[^”\n]*”|‘[^’\n]*’|"[^"\n]*"|'[^'\n]*')""",
    re.MULTILINE,
)


def normalize_sofia_thai(text: str) -> str:
    """Normalize only Sofia-authored Thai prose; never acts as a language filter."""
    if not text:
        return text
    if text.lstrip().startswith(("{", "[")):
        try:
            json.loads(text)
            return text
        except json.JSONDecodeError:
            pass

    parts = _PROTECTED_SEGMENT.split(text)
    for index in range(0, len(parts), 2):
        parts[index] = _THAI_MALE_ENDING.sub(
            lambda match: {
                "ครับผม": "ค่ะ",
                "ครับ": "ค่ะ",
                "ไหมครับ": "ไหมคะ",
                "นะครับ": "นะคะ",
            }[match.group(0)],
            parts[index],
        )
    return "".join(parts)
