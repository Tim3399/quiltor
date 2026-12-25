"""A capability source with fixed answers, for tests that vary one axis."""

from __future__ import annotations

from collections.abc import Mapping

from quiltor.application.capabilities import AxisAvailability, Feature


class StaticCapabilitySource:
    """A capability axis that answers from the given values."""

    def __init__(
        self,
        values: Mapping[Feature, bool] | None = None,
        *,
        default: bool = True,
        axis: str = "runtime",
    ) -> None:
        self._values = dict(values or {})
        self._default = default
        self._axis = axis

    def availability(self, feature: Feature) -> AxisAvailability:
        allowed = self._values.get(feature, self._default)
        reason = "" if allowed else f"{self._axis} disallows {feature.value}"
        return AxisAvailability(allowed, reason)
