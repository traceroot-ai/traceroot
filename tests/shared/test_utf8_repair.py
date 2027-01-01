"""Tests for the shared UTF-8 repair helpers."""

from shared.utf8_repair import repair_bytes, repair_json_strings, repair_text

LONE_SURROGATE = b"\xed\xa0\xbd"
REPLACEMENT = "�"


class TestRepairText:
    def test_valid_text_is_unchanged(self):
        assert repair_text("hello") == "hello"

    def test_a_valid_emoji_is_unchanged(self):
        assert repair_text("Hi \U0001f600 ok") == "Hi \U0001f600 ok"

    def test_a_lone_surrogate_becomes_one_replacement_character(self):
        repaired = repair_text("Hi \ud83d ok")
        assert repaired == f"Hi {REPLACEMENT} ok"
        assert repaired.count(REPLACEMENT) == 1

    def test_the_result_can_be_encoded(self):
        repair_text("Hi \ud83d ok").encode("utf-8")

    def test_a_lone_low_surrogate_is_repaired_too(self):
        assert repair_text("Hi \ude00 ok") == f"Hi {REPLACEMENT} ok"


class TestRepairBytes:
    def test_ascii_is_unchanged(self):
        assert repair_bytes(b"hello") == b"hello"

    def test_valid_utf8_is_unchanged(self):
        assert repair_bytes("Hi \U0001f600 ok".encode()) == "Hi \U0001f600 ok".encode()

    def test_a_lone_surrogate_becomes_one_replacement_character(self):
        repaired = repair_bytes(b"Hi " + LONE_SURROGATE + b" ok")
        assert repaired == f"Hi {REPLACEMENT} ok".encode()
        assert repaired.count(REPLACEMENT.encode()) == 1

    def test_a_surrogate_beside_another_invalid_byte_stays_one_each(self):
        """One broken character is one U+FFFD, whatever else is wrong with the
        field. The general decoder would turn the surrogate's three bytes into
        three replacement characters, and two broken strings would then
        collide.
        """
        repaired = repair_bytes(LONE_SURROGATE + b"\xff")
        assert repaired.decode("utf-8").count(REPLACEMENT) == 2

    def test_other_invalid_utf8_is_repaired(self):
        """Bytes that are not a surrogate's encoding are still repaired."""
        for raw in (b"\xe2\x82", b"\x80", b"\xc0\xaf"):
            repaired = repair_bytes(raw)
            repaired.decode("utf-8")  # must not raise

    def test_the_result_can_be_encoded(self):
        repair_bytes(b"Hi " + LONE_SURROGATE + b" ok").decode("utf-8")


class TestRepairJsonStrings:
    def test_a_nested_string_is_repaired(self):
        payload = {"resourceSpans": [{"spans": [{"name": "Hi \ud83d ok"}]}]}

        repaired = repair_json_strings(payload)

        name = repaired["resourceSpans"][0]["spans"][0]["name"]
        assert name == f"Hi {REPLACEMENT} ok"
        name.encode("utf-8")

    def test_a_list_of_strings_is_repaired(self):
        repaired = repair_json_strings(["a", "b \ud83d c"])

        assert repaired == ["a", f"b {REPLACEMENT} c"]

    def test_non_strings_are_untouched(self):
        payload = {"count": 3, "ratio": 1.5, "flag": True, "none": None}

        assert repair_json_strings(payload) == payload
