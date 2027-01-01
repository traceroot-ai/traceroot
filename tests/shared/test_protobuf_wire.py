"""Tests for the shared protobuf wire primitives."""

import pytest
from google.protobuf.message import DecodeError

from shared.protobuf_wire import read_varint, write_varint


class TestReadVarint:
    def test_a_one_byte_varint(self):
        assert read_varint(b"\x01", 0, 1) == (1, 1)

    def test_a_multi_byte_varint(self):
        # 300 = 0xAC 0x02
        assert read_varint(b"\xac\x02", 0, 2) == (300, 2)

    def test_it_starts_at_the_given_position(self):
        assert read_varint(b"\xff\xac\x02", 1, 3) == (300, 3)

    def test_a_truncated_varint_is_refused(self):
        with pytest.raises(DecodeError):
            read_varint(b"\xac", 0, 1)

    def test_a_varint_that_never_ends_is_refused(self):
        with pytest.raises(DecodeError):
            read_varint(b"\x80" * 12, 0, 12)


class TestWriteVarint:
    def test_a_one_byte_varint(self):
        assert write_varint(1) == b"\x01"

    def test_a_multi_byte_varint(self):
        assert write_varint(300) == b"\xac\x02"

    @pytest.mark.parametrize("value", [0, 1, 127, 128, 300, 16383, 16384, 2**31, 2**63 - 1])
    def test_it_round_trips(self, value):
        encoded = write_varint(value)
        assert read_varint(encoded, 0, len(encoded)) == (value, len(encoded))

    def test_a_negative_value_is_refused(self):
        """A varint is unsigned.

        Shifting a negative value right would leave it negative forever, so the
        loop below would never end and would eat all the memory.
        """
        with pytest.raises(ValueError):
            write_varint(-1)
