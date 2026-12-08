import unittest

from core.text import match_category, parse_category_result

CATEGORIES = ["场景", "人物", "表情"]


class CategoryParserTests(unittest.TestCase):
    def test_reads_both_fields(self):
        self.assertEqual(
            parse_category_result("分类: 场景\n中文名: 教室", CATEGORIES),
            {"category": "场景", "chinese": "教室"},
        )

    def test_strips_code_fence_and_quotes(self):
        self.assertEqual(
            parse_category_result("```\n分类：人物\n中文名：“学生”\n```", CATEGORIES),
            {"category": "人物", "chinese": "学生"},
        )

    def test_trims_trailing_punctuation(self):
        self.assertEqual(
            parse_category_result("分类: 场景。\n中文名: 教室。", CATEGORIES),
            {"category": "场景", "chinese": "教室"},
        )

    def test_single_line_short_answer_counts_as_category(self):
        self.assertEqual(
            parse_category_result("场景", CATEGORIES),
            {"category": "场景", "chinese": ""},
        )

    def test_single_line_prose_is_rejected(self):
        with self.assertRaises(ValueError):
            parse_category_result("我觉得这条应该放在场景里，因为它描述的是地点", CATEGORIES)

    def test_uncategorized_is_not_an_answer(self):
        with self.assertRaises(ValueError):
            parse_category_result("分类: 未分类\n中文名: 测试", CATEGORIES)
        with self.assertRaises(ValueError):
            parse_category_result("分类: 自定义\n中文名: 测试", CATEGORIES)

    def test_empty_answer_is_rejected(self):
        with self.assertRaises(ValueError):
            parse_category_result("", CATEGORIES)


class CategoryWhitelistTests(unittest.TestCase):
    WHITELIST = ["场景", "人物", "背景与环境", "光照", "人物数量"]

    def test_exact_match_wins_over_partial(self):
        # 「人物」和「人物数量」都在清单里：精确同名不能被长的那个抢走
        self.assertEqual(match_category("人物", self.WHITELIST), "人物")

    def test_shorter_answer_folds_into_longer_entry(self):
        self.assertEqual(match_category("背景", self.WHITELIST), "背景与环境")

    def test_longer_answer_folds_into_shorter_entry(self):
        self.assertEqual(match_category("光照氛围", self.WHITELIST), "光照")

    def test_brackets_and_spaces_are_ignored(self):
        self.assertEqual(match_category("背景与环境（Background）", self.WHITELIST), "背景与环境")
        self.assertEqual(match_category(" 场 景 ", self.WHITELIST), "场景")

    def test_single_character_does_not_fold(self):
        self.assertEqual(match_category("光", self.WHITELIST), "")

    def test_unknown_category_returns_empty(self):
        self.assertEqual(match_category("画质", self.WHITELIST), "")

    def test_empty_whitelist_disables_matching(self):
        self.assertEqual(match_category("场景", []), "")


if __name__ == "__main__":
    unittest.main()
