"""Which automatic versions go (T-233, R4 and R6). Dates and sizes only; no files."""

import unittest
from datetime import datetime, timedelta

import _isolation  # noqa: F401

from quiltor.infrastructure.backup.pruning import Version, WorldVersions, fit, thin

NOW = datetime(2026, 12, 27, 18, 0)


def at(days: int, hour: int = 12) -> datetime:
    return (NOW - timedelta(days=days)).replace(hour=hour)


def versions(*made: datetime) -> list[Version]:
    return [Version(f"v{n}", moment) for n, moment in enumerate(made)]


def kept(listed, protected=(), level=0, now=NOW, most=200):
    gone = thin(listed, protected, now, level, most)
    return [version.id for version in listed if version.id not in gone]


class ThinningTests(unittest.TestCase):
    def test_what_stays_by_age(self):
        # (level, ages in days of pairs made on one day, ids that stay)
        for level, days, expected in (
            (0, (6, 6), ["v0", "v1"]),
            (0, (7, 7), ["v1"]),
            (1, (0, 0), ["v0", "v1"]),
            (1, (1, 1), ["v1"]),
        ):
            with self.subTest(level=level, days=days):
                listed = versions(at(days[0], 9), at(days[1], 15))
                self.assertEqual(expected, kept(listed, level=level))

    def test_days_weeks_and_months_keep_their_newest(self):
        # Two days of one calendar week, then two of one month but different weeks.
        week = versions(datetime(2026, 11, 2, 9), datetime(2026, 11, 3, 9))
        self.assertEqual(["v1"], kept(week))
        self.assertEqual(["v0", "v1"], kept(week, now=datetime(2026, 11, 20)))
        month = versions(datetime(2025, 11, 3, 9), datetime(2025, 11, 20, 9))
        self.assertEqual(["v1"], kept(month))
        self.assertEqual(["v0", "v1"], kept(month, now=datetime(2026, 6, 1)))

    def test_each_level_is_at_least_as_hard_as_the_one_before(self):
        listed = versions(*(at(age, hour) for age in range(400, -1, -1) for hour in (9, 15)))
        counts = [len(kept(listed, level=level, most=10_000)) for level in range(5)]
        self.assertEqual(counts, sorted(counts, reverse=True))
        self.assertEqual(5, len(set(counts)))

    def test_two_sittings_a_day_keep_the_evenings(self):
        listed = versions(*(datetime(2026, 12, day, hour) for day in (7, 8) for hour in (11, 17)))
        self.assertEqual(["v1", "v3"], kept(listed, now=datetime(2026, 12, 16, 9)))

    def test_a_change_of_the_clock_moves_no_version_to_another_day(self):
        # 29 March 2026 has 23 hours in Europe: by calendar days the age is the same.
        listed = versions(datetime(2026, 3, 29, 0, 30), datetime(2026, 3, 29, 23, 30))
        self.assertEqual(["v0", "v1"], kept(listed, now=datetime(2026, 4, 4, 0, 10)))
        self.assertEqual(["v1"], kept(listed, now=datetime(2026, 4, 5, 0, 10)))

    def test_a_protected_version_stays_and_stands_for_its_day(self):
        listed = versions(at(8, 9), at(8, 12), at(8, 15))
        self.assertEqual(["v0", "v2"], kept(listed, protected={"v0"}))
        self.assertEqual(["v1"], kept(listed, protected={"v1"})[:1])
        self.assertNotIn("v0", kept(listed, protected={"v2"}))

    def test_no_more_than_the_most(self):
        listed = versions(*(at(0, hour) for hour in range(10)))
        self.assertEqual(["v0", "v7", "v8", "v9"], kept(listed, protected={"v0"}, most=4))


def world(name, ages, size, protected=(), shared=0):
    """Versions of `name`, one per age, each with its own blob of `size` bytes."""
    listed = [
        Version(f"{name}{n}", at(age), frozenset({f"{name}{n}"} | ({"same"} if shared else set())))
        for n, age in enumerate(ages)
    ]
    sizes = {f"{name}{n}": size for n in range(len(ages))} | ({"same": shared} if shared else {})
    return WorldVersions(name, listed, sizes, frozenset(protected))


class AllowanceTests(unittest.TestCase):
    def test_a_smaller_world_loses_nothing_before_it_is_the_largest(self):
        small = world("s", range(30, 0, -1), 1)
        big = world("b", (3, 3, 2, 2, 1, 1), 100)
        removed, used = fit([small, big], 400, NOW)
        ordinary, _ = fit([small, big], 10_000, NOW)
        self.assertEqual(ordinary["s"], removed["s"])
        self.assertTrue(removed["b"])
        self.assertLessEqual(used, 400)

    def test_two_large_worlds_leave_the_novel_alone(self):
        maps = [world(name, range(40, 0, -1), 25) for name in "ab"]
        novel = world("n", [age for age in range(20, 0, -1) for _ in range(4)], 1)
        removed, used = fit([*maps, novel], 512, NOW)
        self.assertEqual(fit([novel], 10_000, NOW)[0]["n"], removed["n"])
        self.assertLessEqual(used, 512)

    def test_one_level_at_a_time_then_the_oldest(self):
        listed = world("w", (20, 20, 10, 10, 2, 2), 10)
        levels = [len(fit([listed], allowance, NOW)[0]["w"]) for allowance in (60, 30, 25, 10)]
        self.assertEqual(levels, sorted(levels))
        removed, used = fit([listed], 10, NOW)
        self.assertEqual({"w0", "w1", "w2", "w3", "w4"}, removed["w"])
        self.assertEqual(10, used)

    def test_a_level_thins_every_stretch_before_the_oldest_goes(self):
        # One of each day stays: the pair of two days ago loses one, not the oldest day its last.
        listed = world("w", (20, 20, 10, 10, 2, 2), 10)
        self.assertEqual({"w0", "w2", "w4"}, fit([listed], 30, NOW)[0]["w"])

    def test_what_is_protected_stays_over_any_allowance(self):
        removed, used = fit([world("w", (3, 2, 1), 10, protected={"w2"})], 10, NOW)
        self.assertEqual({"w0", "w1"}, removed["w"])
        self.assertEqual(10, used)

    def test_a_blob_of_several_versions_counts_once_and_until_the_last_goes(self):
        listed = world("w", (3, 2, 1), 10, shared=1000)
        self.assertEqual(1030, fit([listed], 10_000, NOW)[1])
        self.assertEqual(1010, fit([listed], 1010, NOW)[1])
        self.assertEqual(0, fit([listed], 0, NOW)[1])


if __name__ == "__main__":
    unittest.main()
