"""Importable jobs for the queue worker tests: a worker resolves a job by its import path."""
from flask import current_app
from sqlalchemy import text

from app import db

READ_VALUE = 42


def read_from_database():
    return db.session.execute(text(f'SELECT {READ_VALUE}')).scalar_one()


def break_the_transaction():
    db.session.execute(text('SELECT * FROM a_table_that_does_not_exist'))


def note_then_read(marker_path):
    with open(marker_path, 'a') as marker:
        marker.write(current_app.config.get('PROCESS_ROLE', '') + '\n')
    return read_from_database()
