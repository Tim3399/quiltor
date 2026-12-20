"""Errors of recognising a world's own request again (T-431)."""

from quiltor.application.errors import ApplicationConflict, ApplicationUnavailable


class ConflictingWorldRequest(ApplicationConflict):
    """The same request key was used for different data, or by another account."""

    code = "world.conflicting_request"
    retryable = False


class WorldRequestClaimed(ApplicationUnavailable):
    """Another publisher holds this request's claim and never lets go of it on its own.

    Only the fallback for file systems without hard links can end here: the claim is a file
    that is never taken away from whoever made it, so a crash between claiming and publishing
    leaves it behind and blocks exactly this one key. A new key works. The client renews its
    key once when it sees this code.
    """

    code = "world.request_claimed"
    retryable = False


__all__ = ["ConflictingWorldRequest", "WorldRequestClaimed"]
