"""FIX-114: the tables the tests create from the models hold the same constraints as migrated ones.

The suite's fixture creates and drops tables from the models, so after the first test a PostgreSQL
pass no longer runs on the migrated schema. This builds both in a scratch database of its own, so
that neither the fixture nor test order matters, and fails on any difference in columns, required
values, uniqueness, links or checks.
"""
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest
from sqlalchemy import create_engine, text

from app import db

BACKEND = Path(__file__).resolve().parents[1]
SCRATCH_DATABASE = 'gearcargo_schema_parity'
# The migrations run in the scratch database's own schema; the models' tables go beside them.
MIGRATED, MODEL = 'public', 'parity_model'
MIGRATION_BOOKKEEPING = 'alembic_version'
# The retired plain-text key column keeps its unique index in migrated databases; the models
# no longer declare it and the column is always empty.
KNOWN_DIFFERENCES = {('unique', 'users', 'CREATE UNIQUE INDEX ON USING btree (api_key)', 'migrated only')}
COLUMNS = """SELECT table_name, column_name, is_nullable, udt_name, character_maximum_length
             FROM information_schema.columns WHERE table_schema = :schema"""
CONSTRAINTS = """SELECT rel.relname, con.contype, pg_get_constraintdef(con.oid) FROM pg_constraint con
                 JOIN pg_class rel ON rel.oid = con.conrelid JOIN pg_namespace space ON space.oid = rel.relnamespace
                 WHERE space.nspname = :schema AND con.contype IN ('f', 'c')"""
UNIQUE_INDEXES = "SELECT tablename, indexdef FROM pg_indexes WHERE schemaname = :schema AND indexdef LIKE 'CREATE UNIQUE%'"

pytestmark = pytest.mark.skipif(not os.environ.get('TEST_DATABASE_URL', '').startswith('postgresql'),
                                reason='compares PostgreSQL catalogs')


def described(connection, schema):
    """Every constraint-bearing fact of a schema, with the schema's own name taken out."""
    facts = set()
    for table, column, nullable, kind, length in connection.execute(text(COLUMNS), {'schema': schema}):
        facts.add(('column', table, f'{column} {kind}({length}) nullable={nullable}'))
    for table, kind, definition in connection.execute(text(CONSTRAINTS), {'schema': schema}):
        facts.add(('link' if kind == 'f' else 'check', table, definition.replace(f'{schema}.', '')))
    for table, definition in connection.execute(text(UNIQUE_INDEXES), {'schema': schema}):
        facts.add(('unique', table, re.sub(r'INDEX \S+ ON \S+', 'INDEX ON', definition)))
    return {fact for fact in facts if fact[1] != MIGRATION_BOOKKEEPING}


def differences(connection):
    migrated, model = described(connection, MIGRATED), described(connection, MODEL)
    return ({(*fact, 'migrated only') for fact in migrated - model}
            | {(*fact, 'model only') for fact in model - migrated})


@pytest.fixture
def scratch(app):
    """An engine on a database holding the migrated tables and, in a schema beside them, the models' tables."""
    with app.app_context():
        scratch_url = db.engine.url.set(database=SCRATCH_DATABASE)
        recreate_scratch_database(drop_only=False)
        # A process of its own: the migration environment reconfigures logging for whoever runs it.
        migration = subprocess.run(
            [sys.executable, '-m', 'flask', 'db', 'upgrade'], cwd=BACKEND, capture_output=True, text=True, timeout=600,
            env={**os.environ, 'FLASK_APP': 'app:create_app', 'SECRET_KEY': app.config['SECRET_KEY'],
                 'JWT_SECRET_KEY': app.config['JWT_SECRET_KEY'],
                 'DATABASE_URL': scratch_url.render_as_string(hide_password=False)})
        assert migration.returncode == 0, migration.stderr[-2000:]
        engine = create_engine(scratch_url)
        with engine.begin() as connection:
            connection.execute(text(f'CREATE SCHEMA {MODEL}'))
        model_engine = create_engine(scratch_url.update_query_dict({'options': f'-csearch_path={MODEL}'}))
        db.metadata.create_all(bind=model_engine)
        model_engine.dispose()
        yield engine
        engine.dispose()
        recreate_scratch_database(drop_only=True)


def recreate_scratch_database(drop_only):
    with db.engine.connect().execution_options(isolation_level='AUTOCOMMIT') as connection:
        connection.execute(text(f'DROP DATABASE IF EXISTS {SCRATCH_DATABASE}'))
        if not drop_only:
            connection.execute(text(f'CREATE DATABASE {SCRATCH_DATABASE}'))


def test_model_created_tables_match_migrated_ones(scratch):
    with scratch.connect() as connection:
        assert differences(connection) - KNOWN_DIFFERENCES == set()
        # A reminder may have no vehicle in both (FIX-046).
        assert ('column', 'reminders', 'vehicle_id int4(None) nullable=YES') in described(connection, MIGRATED)


def test_a_model_that_differs_from_the_migrations_is_reported(scratch):
    changes = {
        'ALTER TABLE {model}.reminders ALTER COLUMN title DROP NOT NULL': ('column', 'reminders'),
        'ALTER TABLE {model}.reminders ALTER COLUMN vehicle_id SET NOT NULL': ('column', 'reminders'),
        'DROP INDEX {model}.ix_users_api_key_hash': ('unique', 'users'),
        'ALTER TABLE {model}.reminders DROP CONSTRAINT ck_reminders_due_trigger': ('check', 'reminders'),
        'ALTER TABLE {model}.reminders DROP CONSTRAINT fk_reminders_completed_from': ('link', 'reminders'),
    }
    for change, expected in changes.items():
        with scratch.connect() as connection:
            # Schema changes are transactional here: each one is looked at and then undone.
            trial = connection.begin()
            connection.execute(text(change.format(model=MODEL)))
            reported = {fact[:2] for fact in differences(connection) - KNOWN_DIFFERENCES}
            trial.rollback()

        assert reported == {expected}, change
