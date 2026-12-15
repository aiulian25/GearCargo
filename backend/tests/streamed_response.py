"""A response as `requests` hands it over when asked to stream: nothing is read until the caller reads it."""
from io import BytesIO

import requests
from requests.structures import CaseInsensitiveDict
from urllib3 import HTTPResponse

from app.services.limited_download import CONTENT_LENGTH_HEADER

OK = 200


class CountedBody(BytesIO):
    """What the server sends, counting how much of it has been taken."""

    def __init__(self, content):
        super().__init__(content)
        self.bytes_taken = 0

    def read(self, size=-1):
        taken = super().read(size)
        self.bytes_taken += len(taken)
        return taken


def streamed_response(body, headers):
    response = requests.Response()
    response.status_code = OK
    response.headers = CaseInsensitiveDict(headers)
    response.raw = HTTPResponse(body=body, headers=headers, status=OK, preload_content=False)
    return response


def remote_file(content):
    """The download of a stored file: its server declares the size, as a WebDAV server does."""
    return streamed_response(BytesIO(content), {CONTENT_LENGTH_HEADER: str(len(content))})
