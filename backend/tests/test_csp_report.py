"""The anonymous CSP violation sink reads a bounded body and logs bounded fields (audit C-1).

Before, it logged whatever length it was sent, malformed reports answered 500, and the log
redaction made four 300 KB reports stop every web worker for six minutes.
"""
import gc
import io
import json
import logging

import pytest

from app import create_app
from app.services.csp_report import MAX_FIELD_LENGTH, MAX_REPORT_BYTES

REPORT_PATH = '/api/csp-report'
REPORT_TYPE = 'application/csp-report'
LOG_MARK = '[CSP]'
REPORTS_PER_MINUTE = 20
SCRIPT_REPORT = {'blocked-uri': 'https://evil.example/x.js', 'violated-directive': 'script-src'}


@pytest.fixture()
def reporting_client(app):
    # With the limiter enabled, as production runs it.
    config = type('ReportingConfig', (), {**app.config, 'RATELIMIT_ENABLED': True,
                                         'RATELIMIT_STORAGE_URL': 'memory://'})
    return create_app(config).test_client()


def logged_reports(caplog):
    return [record.getMessage() for record in caplog.records if LOG_MARK in record.getMessage()]


def post_report(client, report):
    return client.post(REPORT_PATH, content_type=REPORT_TYPE, data=json.dumps({'csp-report': report}))


def test_reports_work_with_rate_limiting_off_after_another_app_existed(app):
    # Audit L-18: a limiter decorator applied with the limiter off kept a weak reference to the
    # last app built; once that app was gone, every report raised ReferenceError.
    client = app.test_client()
    create_app(type('OtherConfig', (), dict(app.config)))
    gc.collect()

    assert post_report(client, SCRIPT_REPORT).status_code == 204


def test_the_report_limit_still_applies(reporting_client):
    statuses = [post_report(reporting_client, SCRIPT_REPORT).status_code for _ in range(REPORTS_PER_MINUTE + 1)]

    assert statuses == [204] * REPORTS_PER_MINUTE + [429]


def test_a_browser_report_is_logged(reporting_client, caplog):
    with caplog.at_level(logging.WARNING):
        response = post_report(reporting_client, {
            'blocked-uri': 'https://evil.example/x.js', 'violated-directive': 'script-src',
            'document-uri': 'https://cars.example/vehicles', 'source-file': 'https://cars.example/app.js',
            'line-number': 12, 'column-number': 3})
    assert response.status_code == 204
    (line,) = logged_reports(caplog)
    assert "blocked-uri='https://evil.example/x.js'" in line and "directive='script-src'" in line
    assert "source='https://cars.example/app.js':12:3" in line


def test_a_report_about_a_browser_extension_is_dropped(reporting_client, caplog):
    with caplog.at_level(logging.WARNING):
        response = post_report(reporting_client, {'blocked-uri': 'chrome-extension://abcdef/inject.js'})
    assert response.status_code == 204
    assert logged_reports(caplog) == []


@pytest.mark.parametrize('body', [
    b'', b'not json', b'[1]', b'"text"', b'7', b'null',
    b'{"csp-report": "text"}', b'{"csp-report": [1]}', b'[' * 5000,
])
def test_a_body_that_is_not_a_report_is_refused_and_not_logged(reporting_client, caplog, body):
    with caplog.at_level(logging.WARNING):
        response = reporting_client.post(REPORT_PATH, content_type=REPORT_TYPE, data=body)
    assert response.status_code == 400
    assert logged_reports(caplog) == []


def test_fields_of_another_type_do_not_break_the_sink(reporting_client, caplog):
    with caplog.at_level(logging.WARNING):
        response = post_report(reporting_client, {
            'blocked-uri': 5, 'document-uri': ['a', 'list'], 'source-file': None, 'line-number': {'deep': 1}})
    assert response.status_code == 204
    (line,) = logged_reports(caplog)
    assert "blocked-uri='5'" in line and "document='unknown'" in line and "source='':" in line


def test_an_oversized_body_is_refused_whether_or_not_its_length_is_declared(reporting_client, caplog):
    oversized = json.dumps({'csp-report': {'document-uri': 'A' * MAX_REPORT_BYTES}}).encode()
    with caplog.at_level(logging.WARNING):
        declared = reporting_client.post(REPORT_PATH, content_type=REPORT_TYPE, data=oversized)
        streamed = reporting_client.post(REPORT_PATH, content_type=REPORT_TYPE, input_stream=io.BytesIO(oversized),
                                         environ_overrides={'wsgi.input_terminated': True})
    assert declared.status_code == 413 and streamed.status_code == 413
    assert logged_reports(caplog) == []


def test_long_fields_are_cut_before_they_reach_the_log(reporting_client, caplog):
    # Letters that no redaction pattern replaces: the log capture sees the record after redaction.
    long_value = 'https://evil.example/' + 'z' * (MAX_REPORT_BYTES // 8)
    with caplog.at_level(logging.WARNING):
        response = post_report(reporting_client, {
            'blocked-uri': long_value, 'document-uri': long_value, 'source-file': long_value,
            'violated-directive': long_value, 'line-number': long_value, 'column-number': long_value})
    assert response.status_code == 204
    (line,) = logged_reports(caplog)
    assert 'z' * MAX_FIELD_LENGTH not in line
    assert len(line) < 7 * MAX_FIELD_LENGTH
