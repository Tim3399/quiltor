"""For requests that carry a credential."""

from __future__ import annotations

import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Never replay a credential to a redirect target.

    The endpoints are configured base URLs, not navigation URLs. Requiring the caller to
    configure the final endpoint also prevents urllib from forwarding Authorization across
    origins on an attacker-controlled redirect.
    """

    def redirect_request(self, *args, **kwargs):
        return None
