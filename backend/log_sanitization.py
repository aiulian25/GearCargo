"""Capability-safe formatting shared by the application and HTTP server.

Kept outside app so Gunicorn can import it before loading the Flask application.
Query strings and fragments are omitted wholesale: an allowlist of secret query
keys would miss aliases, repeated keys and future bearer parameters.
"""
import copy
import logging
import re
from urllib.parse import unquote, urlsplit, urlunsplit

# Without a length limit the scheme search rescans a long run of letters from each of its
# positions, and redaction time grows with the square of the text length. A longer run is
# matched from its last characters; the URL that follows it is redacted all the same.
_LONGEST_SCHEME = 64
_URL = re.compile(r'(?:[a-z][a-z0-9+.-]{0,' + str(_LONGEST_SCHEME - 1) + r'}://|/|%(?:25)*[0-9a-f]{2})[^\s\"\'\\]*', re.I)
# One message, traceback or stack is redacted and written up to this length.
# ponytail: one limit for all three, so a chained traceback beyond it loses its middle frames;
# give tracebacks their own larger limit if that ever hides a cause.
MAX_LOG_TEXT_LENGTH = 16 * 1024
# Left free for the omission note: text shortened once is not shortened again by the next handler.
_OMISSION_NOTE_ROOM = 1024
_CAPABILITY_PATHS = (
    ('/api/reports/shared/', '/api/reports/shared/<token>'),
    ('/shared/report/', '/shared/report/<token>'),
    ('/api/calendar/feed/', '/api/calendar/feed/<token>'),
    ('/uploads/', '/uploads/<path:filename>'),
)
_HEADER = re.compile(r'\b(authorization|proxy-authorization|cookie|set-cookie|referer|referrer|x-api-key)'
                     r'([\"\']?\s*[:=]\s*)(?:\"[^\"\n]*\"|\'[^\'\n]*\'|[^\n]+)', re.I)
_PROTOCOL_ERROR = re.compile(r'Invalid request from ip=[^\n]*')


def sanitized_url(value):
    """Remove known path capabilities and all query/fragment data in log text."""
    decoded = value
    for _ in range(4):
        next_value = unquote(decoded)
        if next_value == decoded:
            break
        decoded = next_value
    else:
        # Deeply escaped/malformed targets cannot be safely classified.
        return '[redacted-url]'
    try:
        # A request target beginning // is still a path, not a URL authority.
        network_credentials = decoded.startswith('//') and '@' in decoded[2:].split('/', 1)[0]
        relative = decoded.startswith('/') and not network_credentials
        parts = urlsplit('http://log.invalid' + decoded if relative else decoded)
    except ValueError:
        return '[redacted-url]'
    path = parts.path
    normalized_path = re.sub('/+', '/', path)
    for prefix, template in _CAPABILITY_PATHS:
        if normalized_path.lower().startswith(prefix):
            suffix = '/pdf' if prefix == '/api/reports/shared/' and normalized_path.lower().endswith('/pdf') else ''
            path = template + suffix
            break
    # Never log credentials embedded in a URL authority, either.
    authority = '' if relative else parts.netloc.rsplit('@', 1)[-1]
    # Preserve the original spelling when no sensitive content was found (e.g.
    # traceback filesystem paths). Decode only for classification, not output.
    if path == parts.path and not (parts.query or parts.fragment or '@' in parts.netloc):
        return value
    if relative:
        return path + ('?REDACTED' if parts.query else '') + ('#REDACTED' if parts.fragment else '')
    return urlunsplit((parts.scheme, authority, path,
                       'REDACTED' if parts.query else '',
                       'REDACTED' if parts.fragment else ''))


def redact_capabilities(text):
    if not text:
        return text
    text = _PROTOCOL_ERROR.sub('Invalid HTTP request [details omitted]', text)
    text = _HEADER.sub(lambda match: match.group(1) + match.group(2) + '[redacted-header]', text)
    return _URL.sub(lambda match: sanitized_url(match.group()), text)


def bounded_log_text(text):
    """Keep the start and the end of oversized log text, so redaction time and log volume stay bounded."""
    if not text or len(text) <= MAX_LOG_TEXT_LENGTH:
        return text
    kept = (MAX_LOG_TEXT_LENGTH - _OMISSION_NOTE_ROOM) // 2
    # A token cut in two no longer looks like the URL, token or address it is and would escape
    # redaction, so the piece of it on either side of the gap goes too.
    head_and_cut_token = text[:kept].rsplit(None, 1)
    cut_token_and_tail = text[-kept:].split(None, 1)
    head = head_and_cut_token[0] if len(head_and_cut_token) == 2 else ''
    tail = cut_token_and_tail[1] if len(cut_token_and_tail) == 2 else ''
    return f'{head} [{len(text) - len(head) - len(tail)} characters omitted] {tail}'


class CapabilitySafeFormatter(logging.Formatter):
    """Sanitize messages and formatted tracebacks before final text/JSON encoding."""
    def __init__(self, wrapped=None, redact=None):
        super().__init__()
        self.wrapped = wrapped or logging.Formatter('%(message)s')
        self.redact = redact or redact_capabilities

    def format(self, record):
        # Formatters cache exc_text. Isolate that cache from other handlers.
        record = copy.copy(record)
        try:
            record.msg = self.redact(bounded_log_text(record.getMessage()))
            record.args = ()
            if record.exc_info and not record.exc_text:
                record.exc_text = self.wrapped.formatException(record.exc_info)
            if record.exc_text:
                record.exc_text = self.redact(bounded_log_text(record.exc_text))
            # Prevent a wrapped formatter from reconstructing the raw exception.
            record.exc_info = None
            if record.stack_info:
                record.stack_info = self.redact(bounded_log_text(record.stack_info))
            return self.wrapped.format(record)
        except Exception:
            # Logging failures must neither expose the raw record nor abort a
            # request. Keep a diagnostic without interpolating unsafe arguments.
            return '[log formatting failed; record omitted]'
