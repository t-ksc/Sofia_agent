from sofia_runtime.persona import (
    SOFIA_PERSONA_INSTRUCTIONS,
    normalize_sofia_thai,
)


def test_sofia_persona_is_language_independent():
    assert "female AI assistant" in SOFIA_PERSONA_INSTRUCTIONS
    assert "language the user is currently using" in SOFIA_PERSONA_INSTRUCTIONS
    assert "fixed language list" in SOFIA_PERSONA_INSTRUCTIONS
    assert "switch naturally" in SOFIA_PERSONA_INSTRUCTIONS
    assert "Do not force gendered particles" in SOFIA_PERSONA_INSTRUCTIONS
    assert "For Thai responses" in SOFIA_PERSONA_INSTRUCTIONS


def test_normalizes_feminine_thai_sentence_endings():
    assert normalize_sofia_thai("สวัสดีครับ") == "สวัสดีค่ะ"
    assert normalize_sofia_thai("เข้าใจไหมครับ") == "เข้าใจไหมคะ"
    assert normalize_sofia_thai("ได้เลยนะครับ") == "ได้เลยนะคะ"
    assert normalize_sofia_thai("รับทราบครับ,") == "รับทราบค่ะ,"
    assert normalize_sofia_thai("Hello, how can I help you?") == "Hello, how can I help you?"
    assert normalize_sofia_thai("Hola, ¿cómo puedo ayudarte?") == "Hola, ¿cómo puedo ayudarte?"
    assert normalize_sofia_thai("Bonjour, comment puis-je vous aider ?") == "Bonjour, comment puis-je vous aider ?"


def test_preserves_quoted_code_blockquotes_and_json():
    assert normalize_sofia_thai('ผู้ใช้พูดว่า "ขอบคุณครับ"') == 'ผู้ใช้พูดว่า "ขอบคุณครับ"'
    assert normalize_sofia_thai("ตัวอย่าง: `สวัสดีครับ`") == "ตัวอย่าง: `สวัสดีครับ`"
    assert normalize_sofia_thai("> ผู้ใช้: สวัสดีครับ\nตอบกลับครับ") == "> ผู้ใช้: สวัสดีครับ\nตอบกลับค่ะ"
    assert normalize_sofia_thai('{"message":"สวัสดีครับ"}') == '{"message":"สวัสดีครับ"}'
