"""Stable application failures owned by version-history reads."""

from quiltor.application.errors import (
    ApplicationNotFound,
    ApplicationUnavailable,
    InvalidApplicationInput,
)


class HistoryRequestInvalid(InvalidApplicationInput):
    code = "history.request_invalid"


class HistoryRevisionNotFound(ApplicationNotFound):
    code = "history.revision_not_found"


class HistoryComparisonBusy(ApplicationUnavailable):
    """The comparisons before this one took too long: retry once they ended (T-692)."""

    code = "history.comparison_busy"


__all__ = ["HistoryComparisonBusy", "HistoryRequestInvalid", "HistoryRevisionNotFound"]
