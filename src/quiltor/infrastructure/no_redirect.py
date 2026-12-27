"""For requests that must be answered by the address they were sent to."""

from __future__ import annotations

import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Never follow a redirect: the caller configures the final address.

    For a request with a credential, so that urllib never forwards Authorization to another
    origin; for the metadata of a download, which carries none, so that no other host answers.
    """

    def redirect_request(self, *args, **kwargs):
        return None
