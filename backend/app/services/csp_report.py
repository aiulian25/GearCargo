"""What the anonymous Content-Security-Policy violation sink accepts from a browser (S27).

The route is public and what it receives ends in the log, so the body and every field are bounded here.
"""
import json
from dataclasses import dataclass

MAX_REPORT_BYTES = 16 * 1024
MAX_FIELD_LENGTH = 300
UNKNOWN = 'unknown'
WRAPPER_KEY = 'csp-report'
BLOCKED_URI_KEY = 'blocked-uri'
VIOLATED_DIRECTIVE_KEY = 'violated-directive'
EFFECTIVE_DIRECTIVE_KEY = 'effective-directive'
DOCUMENT_URI_KEY = 'document-uri'
SOURCE_FILE_KEY = 'source-file'
LINE_NUMBER_KEY = 'line-number'
COLUMN_NUMBER_KEY = 'column-number'
BROWSER_EXTENSION_SCHEMES = ('chrome-extension:', 'moz-extension:', 'safari-extension:', 'ms-browser-extension:')


@dataclass(frozen=True)
class ViolationReport:
    blocked_uri: str
    directive: str
    document_uri: str
    source_file: str
    line_number: str
    column_number: str

    @property
    def from_browser_extension(self):
        """Extensions inject resources into every page; such a report says nothing about the app."""
        return self.blocked_uri.startswith(BROWSER_EXTENSION_SCHEMES)


def read_report_body(content_length, stream):
    """The request body, or None when it is larger than a violation report can be."""
    if (content_length or 0) > MAX_REPORT_BYTES:
        return None
    body = stream.read(MAX_REPORT_BYTES + 1)
    return body if len(body) <= MAX_REPORT_BYTES else None


def _field(report, key, default):
    value = report.get(key, default)
    if not isinstance(value, (str, int, float)):
        return default
    return str(value)[:MAX_FIELD_LENGTH]


def parse_violation_report(body):
    """The report in a request body with every field bounded, or None when the body is not a report."""
    try:
        document = json.loads(body)
    except (ValueError, RecursionError):
        return None
    if not isinstance(document, dict):
        return None
    report = document.get(WRAPPER_KEY, document)  # Chrome wraps the report under this key.
    if not isinstance(report, dict):
        return None
    violated_directive = _field(report, VIOLATED_DIRECTIVE_KEY, UNKNOWN)
    return ViolationReport(
        blocked_uri=_field(report, BLOCKED_URI_KEY, UNKNOWN),
        directive=_field(report, EFFECTIVE_DIRECTIVE_KEY, violated_directive),
        document_uri=_field(report, DOCUMENT_URI_KEY, UNKNOWN),
        source_file=_field(report, SOURCE_FILE_KEY, ''),
        line_number=_field(report, LINE_NUMBER_KEY, ''),
        column_number=_field(report, COLUMN_NUMBER_KEY, ''),
    )
