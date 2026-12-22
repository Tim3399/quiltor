"""The helpers of json_values narrow decoded JSON and refuse everything else."""

import unittest
from types import MappingProxyType

import _isolation  # noqa: F401

from quiltor.domain.json_values import as_array, as_mapping, as_object, object_rows, text_field


class AsObjectTests(unittest.TestCase):
    def test_a_dict_with_string_keys_is_returned_as_the_same_object(self):
        value = {"a": 1, "b": [2]}
        self.assertIs(as_object(value), value)

    def test_an_empty_dict_is_an_object(self):
        value: dict[str, object] = {}
        self.assertIs(as_object(value), value)

    def test_nested_values_are_left_untouched(self):
        inner = {"c": None}
        value = {"a": inner, "b": [inner]}
        result = as_object(value)
        assert result is not None
        self.assertIs(result["a"], inner)
        self.assertEqual(result["b"], [inner])

    def test_a_dict_with_a_non_string_key_is_not_an_object(self):
        self.assertIsNone(as_object({1: "a"}))
        self.assertIsNone(as_object({"a": 1, 2: "b"}))
        self.assertIsNone(as_object({None: 1}))

    def test_a_list_is_not_an_object(self):
        self.assertIsNone(as_object([]))
        self.assertIsNone(as_object([("a", 1)]))

    def test_scalars_and_none_are_not_objects(self):
        for value in (None, 0, 1.5, True, "", "text", b"x", ("a",), {"a"}):
            with self.subTest(value=value):
                self.assertIsNone(as_object(value))


class AsArrayTests(unittest.TestCase):
    def test_a_list_is_returned_as_the_same_object(self):
        value = [1, "a", None]
        self.assertIs(as_array(value), value)

    def test_an_empty_list_is_an_array(self):
        value: list[object] = []
        self.assertIs(as_array(value), value)

    def test_nested_items_are_left_untouched(self):
        inner = {"a": 1}
        result = as_array([inner, [inner]])
        assert result is not None
        self.assertIs(result[0], inner)

    def test_a_dict_is_not_an_array(self):
        self.assertIsNone(as_array({}))
        self.assertIsNone(as_array({"a": 1}))

    def test_scalars_none_and_tuples_are_not_arrays(self):
        for value in (None, 0, 1.5, False, "", "text", b"x", (1,), {1}):
            with self.subTest(value=value):
                self.assertIsNone(as_array(value))


class AsMappingTests(unittest.TestCase):
    def test_a_dict_and_a_read_only_mapping_are_mappings(self):
        value = {"a": 1}
        self.assertIs(as_mapping(value), value)
        proxy = MappingProxyType({"a": 1})
        self.assertIs(as_mapping(proxy), proxy)

    def test_a_mapping_with_a_key_that_is_not_a_string_is_refused(self):
        self.assertIsNone(as_mapping({1: "a"}))
        self.assertIsNone(as_mapping(MappingProxyType({("a",): 1})))

    def test_lists_scalars_and_none_are_not_mappings(self):
        for value in (None, 0, "", "text", [("a", 1)], (("a", 1),)):
            with self.subTest(value=value):
                self.assertIsNone(as_mapping(value))


class RowHelperTests(unittest.TestCase):
    def test_object_rows_keeps_the_objects_in_order_and_skips_other_items(self):
        first, second = {"id": "a"}, {"id": "b"}
        rows = object_rows([first, None, "x", [first], {1: "a"}, second])
        self.assertEqual(len(rows), 2)
        self.assertIs(rows[0], first)
        self.assertIs(rows[1], second)

    def test_object_rows_of_anything_but_a_list_is_empty(self):
        for value in (None, "", "text", 0, 5, True, {}, {"a": {}}, ({"a": 1},)):
            with self.subTest(value=value):
                self.assertEqual(object_rows(value), [])

    def test_text_field_reads_strings_only(self):
        row = {"id": "a", "empty": "", "number": 5, "none": None}
        self.assertEqual(text_field(row, "id"), "a")
        for key in ("empty", "number", "none", "missing"):
            with self.subTest(key=key):
                self.assertEqual(text_field(row, key), "")


if __name__ == "__main__":
    unittest.main()
