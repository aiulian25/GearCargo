"""FIX-039: the duplicate-removal script only reports, and only the account it is asked about.

It used to select equal vehicle, date, amount and type across every account whatever --user-id
said, delete all but the lowest id, and remove receipt files before its transaction committed.
"""
import importlib.util
import os
import subprocess
import sys
from datetime import date
from decimal import Decimal
from pathlib import Path

import pytest

from app import db
from app.models import Attachment, Entry, TaxEntry, User, Vehicle

SCRIPT = Path(__file__).resolve().parents[2] / 'scripts' / 'deduplicate_entries.py'
UNREACHABLE_DATABASE = 'postgresql://nobody:nothing@127.0.0.1:1/none'
SAME_DAY, SAME_AMOUNT = date(2026, 3, 1), Decimal('55')


def script_module():
    specification = importlib.util.spec_from_file_location('lookalike_report', SCRIPT)
    module = importlib.util.module_from_spec(specification)
    specification.loader.exec_module(module)
    return module


def test_execute_is_refused_before_any_database_is_contacted():
    result = subprocess.run([sys.executable, str(SCRIPT), '--execute', '--user-id', '1'], capture_output=True,
                            text=True, timeout=30, env={**os.environ, 'DATABASE_URL': UNREACHABLE_DATABASE})

    assert result.returncode == script_module().WRITES_SUSPENDED_EXIT_CODE
    assert 'no longer deletes anything' in result.stderr


def test_the_script_holds_no_statement_that_changes_data():
    source = SCRIPT.read_text()

    assert not [word for word in ('DELETE FROM', 'UPDATE ', 'INSERT ', 'os.remove', '.unlink(', '.commit(')
                if word in source]
    assert 'set_session(readonly=True)' in source


def two_taxes_with_a_receipt(owner_name, tmp_path):
    owner = User(username=owner_name, email=f'{owner_name}@example.invalid', is_active=True)
    owner.set_password('TestOnlyPassword123!')
    db.session.add(owner)
    db.session.flush()
    vehicle = Vehicle(user_id=owner.id, name='Car')
    db.session.add(vehicle)
    db.session.flush()
    taxes = [TaxEntry(user_id=owner.id, vehicle_id=vehicle.id, date=SAME_DAY, amount=SAME_AMOUNT, title=title)
             for title in ('Road tax', 'Inspection fee')]
    db.session.add_all(taxes)
    db.session.flush()
    receipt = tmp_path / f'{owner_name}-receipt.pdf'
    receipt.write_bytes(b'receipt')
    db.session.add(Attachment(user_id=owner.id, vehicle_id=vehicle.id, entry_id=taxes[1].id,
                              filename=receipt.name, filepath=str(receipt)))
    db.session.commit()
    return owner.id, [tax.id for tax in taxes], receipt


@pytest.mark.skipif(not os.environ.get('TEST_DATABASE_URL', '').startswith('postgresql'),
                    reason='the script reads PostgreSQL')
def test_the_report_names_only_the_asked_account_and_changes_nothing(app, user, tmp_path, monkeypatch, capsys):
    asked, asked_ids, asked_receipt = two_taxes_with_a_receipt('asked', tmp_path)
    other, other_ids, other_receipt = two_taxes_with_a_receipt('other', tmp_path)
    db.session.remove()
    script = script_module()
    monkeypatch.setenv('DATABASE_URL', os.environ['TEST_DATABASE_URL'])
    monkeypatch.setattr(sys, 'argv', [str(SCRIPT), '--user-id', str(asked)])

    assert script.main() == 0
    connection = script.get_db_connection()
    with connection.cursor() as cursor:
        scoped = script.find_lookalikes(cursor, asked)
        everyone = script.find_lookalikes(cursor, None)
        with pytest.raises(Exception, match='read-only'):
            cursor.execute('DELETE FROM attachments')
    connection.close()

    report = capsys.readouterr().out
    assert [(group['user_id'], group['ids']) for group in scoped] == [(asked, asked_ids)]
    assert sorted(group['user_id'] for group in everyone) == sorted([asked, other])
    assert f'user={asked} ' in report and f'user={other} ' not in report
    assert Entry.query.count() == 4 and Attachment.query.count() == 2
    assert asked_receipt.exists() and other_receipt.exists()
