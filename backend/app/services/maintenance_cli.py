"""Start-up for operator scripts that read or repair stored data (FIX-125).

The application factory runs restore recovery and can create the first administrator, so a preview
made through it changed the installation, and a repair made through it wrote while a restore was
waiting for recovery. A maintenance script gets the application's settings and database and nothing
else, and holds the shared restore lease for as long as it works: it does not start while a restore
is running or awaits recovery, and a restore does not start under it.
"""
from contextlib import contextmanager
import sys

from flask import Flask

from app import _with_psycopg2_driver, db
from app.services.restore_transaction import RestoreBusy, activity_guard

BLOCKED_EXIT_CODE = 3
BLOCKED_MESSAGE = ('Not started: {reason} Nothing was read or changed. '
                   'Let the restore finish, or recover it, and run this again.')


def create_maintenance_app():
    app = Flask(__name__)
    app.config.from_object('app.config.Config')
    app.config['SQLALCHEMY_DATABASE_URI'] = _with_psycopg2_driver(app.config['SQLALCHEMY_DATABASE_URI'])
    db.init_app(app)
    return app


@contextmanager
def maintenance_session():
    """The settings, the database and the shared restore lease; raises RestoreBusy when a restore has them."""
    with create_maintenance_app().app_context(), activity_guard():
        yield


def run_maintenance(operation):
    """Run `operation` in a maintenance session and return its exit code; refuse visibly during a restore."""
    try:
        with maintenance_session():
            return operation() or 0
    except RestoreBusy as blocked:
        print(BLOCKED_MESSAGE.format(reason=blocked), file=sys.stderr)
        return BLOCKED_EXIT_CODE
