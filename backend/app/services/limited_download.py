"""Take a file a remote server sends, and no more of it than a limit.

Audit N-07: the external restore asked for a streamed response and then read all of it at once,
whatever its size. Nothing looked at that size until the whole file was in memory, and a preview
never looked at it. A server the restore was pointed at could send more than the worker has memory for.
"""
from io import BytesIO

CONTENT_LENGTH_HEADER = 'Content-Length'
READ_PIECE_BYTES = 64 * 1024


class DownloadTooLarge(Exception):
    def __init__(self, limit):
        super().__init__(f'The remote file is larger than {limit} bytes.')
        self.limit = limit


def _declared_bytes(response):
    try:
        return int(response.headers.get(CONTENT_LENGTH_HEADER, ''))
    except ValueError:
        return None  # not declared, or not a number: only what arrives can be counted


def _read_within(response, limit):
    declared = _declared_bytes(response)
    if declared is not None and declared > limit:
        raise DownloadTooLarge(limit)
    received = BytesIO()
    for piece in response.iter_content(READ_PIECE_BYTES):
        received.write(piece)
        # A server may declare no size, or a wrong one, so what arrives is counted too.
        if received.tell() > limit:
            raise DownloadTooLarge(limit)
    return received.getvalue()


def read_body(response, limit):
    """The whole body of a streamed `requests` response of at most `limit` bytes.

    Raises DownloadTooLarge as soon as the server declares or has sent more. The connection is closed
    either way: one whose body is not read to its end is not given back otherwise.
    """
    try:
        return _read_within(response, limit)
    finally:
        response.close()
