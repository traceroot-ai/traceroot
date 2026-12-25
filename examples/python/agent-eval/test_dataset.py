from unittest import TestCase

from mentions import mentions


class TestMentions(TestCase):
    def test_list_spacing_does_not_change_matches(self):
        for answer in ("[495.20,378.90]", "[495.20, 378.90]"):
            with self.subTest(answer=answer):
                self.assertTrue(mentions(answer, 495.20))
                self.assertTrue(mentions(answer, 378.90))

    def test_only_one_price_matches(self):
        self.assertTrue(mentions("[495.20,379.90]", 495.20))
        self.assertFalse(mentions("[495.20,379.90]", 378.90))

    def test_grouped_amount_is_one_number(self):
        self.assertTrue(mentions("$1,136.70", 1136.7))
        self.assertFalse(mentions("$1,495.20", 495.20))
