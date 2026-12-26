"""HTTP policy for publication lookups carrying a private DOI or API key."""

from urllib.request import HTTPErrorProcessor


class RawStatus(HTTPErrorProcessor):
    """Return all statuses before urllib can follow Location or retry authentication."""

    def http_response(self, request, response):
        return response

    https_response = http_response
