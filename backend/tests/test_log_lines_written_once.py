"""Each application log record is written once (audit L-9).

In a fresh process (a gunicorn worker) the root logger has no handler yet, so Flask gives the app logger its
default handler, and configure_logging then gave the root logger another while the app logger, and every
module logger below it, still propagated to the root: each line reached the container log twice. pytest has
its own handlers on the root logger, which hide this, so the tests start from a root logger without handlers.
"""
import io
import logging

import pytest
from flask import Flask

from app.utils.logging_config import configure_logging

PROBE = 'L-9 probe line'
APPLICATION = 'l9probe'


def stream_writers(logger):
    """The stream handlers a record of `logger` reaches, as logging walks towards the root."""
    writers = []
    while logger:
        writers += [handler for handler in logger.handlers if type(handler) is logging.StreamHandler]
        if not logger.propagate:
            break
        logger = logger.parent
    return writers


@pytest.fixture()
def fresh_process(monkeypatch):
    monkeypatch.setattr(logging.getLogger(), 'handlers', [])
    configure_logging(Flask(APPLICATION))


@pytest.mark.parametrize('logger_name', [APPLICATION, f'{APPLICATION}.services.probe', 'werkzeug'],
                         ids=['application', 'module', 'library'])
def test_a_log_record_reaches_the_log_once(fresh_process, logger_name):
    logger = logging.getLogger(logger_name)
    writers = stream_writers(logger)
    log = io.StringIO()
    previous_streams = [writer.setStream(log) for writer in writers]
    try:
        logger.warning(PROBE)
    finally:
        for writer, stream in zip(writers, previous_streams):
            writer.setStream(stream)

    assert log.getvalue().count(PROBE) == 1, log.getvalue()
