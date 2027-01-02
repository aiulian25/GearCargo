"""FIX-121: an expense whose detail row is missing stops a backup and shows in the record scan.

Such a row comes from an incomplete database restore. The ledger counted its amount, but the scan
and the personal backup read expenses joined to their detail table, so the expense left both
without a trace and a restore of that backup gave a vehicle with nothing spent.
"""
import json
from datetime import date
from decimal import Decimal
from io import BytesIO

import pytest

from app import db
from app.models import Backup, BackupSchedule, Entry, FuelEntry, ServiceEntry, User, Vehicle
from app.routes.backup import gather_user_data
from app.services import process_scheduled_backups
from app.services.backup_schema import ENTRY_COLLECTIONS, MODELS, BackupSchemaError
from app.services.domain_scan import MISSING_DETAILS_KEY, scan_records
from app.services.scheduler_ownership import run_due_job
from app.utils.timeutils import utc_naive_now
from tests.test_scheduler_coordination import definition

EXPORT_URL = '/api/backup/export'
IMPORT_URL = '/api/backup/import'
AMOUNT = Decimal('50')
EXPENSE_TYPES = {MODELS[kind].__mapper_args__['polymorphic_identity']: kind for kind in ENTRY_COLLECTIONS}


def expense_without_details(user, expense_type):
    """What an incomplete database restore leaves: the base row of an expense and nothing else."""
    vehicle = Vehicle(user_id=user.id, name='Car')
    db.session.add(vehicle)
    db.session.flush()
    entry_id = db.session.connection().execute(Entry.__table__.insert().values(
        user_id=user.id, vehicle_id=vehicle.id, date=date(2025, 5, 1), currency='GBP',
        type=expense_type, amount=AMOUNT)).inserted_primary_key[0]
    db.session.commit()
    return entry_id


@pytest.mark.parametrize('expense_type', sorted(EXPENSE_TYPES))
def test_a_backup_refuses_an_expense_without_its_details(user, expense_type):
    expense_without_details(user, expense_type)

    with pytest.raises(BackupSchemaError, match='missing their details') as refusal:
        gather_user_data(user, False)

    assert refusal.value.issue['path'] == EXPENSE_TYPES[expense_type]


@pytest.mark.parametrize('expense_type', sorted(EXPENSE_TYPES))
def test_the_record_scan_lists_an_expense_without_its_details(app, user, expense_type):
    entry_id = expense_without_details(user, expense_type)

    report = scan_records()

    assert [(issue['table'], issue['id'], issue['message_key']) for issue in report['issues']] == [
        ('entries', entry_id, MISSING_DETAILS_KEY)]
    assert f'"{expense_type}"' in report['issues'][0]['reason']


@pytest.mark.parametrize('export_format', ['zip', 'json'])
def test_both_export_formats_answer_with_the_reason_and_make_no_backup(client, user, auth_headers, export_format):
    expense_without_details(user, 'fuel')

    response = client.post(EXPORT_URL, headers=auth_headers(user.id),
                           json={'format': export_format, 'include_attachments': False})

    assert response.status_code == 400, response.json
    assert 'missing their details' in response.json['error']
    assert [backup.status for backup in Backup.query.filter_by(user_id=user.id)] == ['failed']


def test_a_scheduled_backup_fails_and_stores_nothing(app, user):
    expense_without_details(user, 'fuel')
    now = utc_naive_now()
    db.session.add(BackupSchedule(user_id=user.id, enabled=True, frequency='weekly', day_of_week=now.weekday(),
                                  hour=now.hour, include_attachments=False))
    db.session.commit()

    run_due_job(app, 'send_scheduled_backups', definition(app, process_scheduled_backups,
                                                          name='send_scheduled_backups'))

    db.session.expire_all()
    scheduled = Backup.query.filter_by(user_id=user.id).one()
    assert (scheduled.status, scheduled.filename) == ('failed', None)
    assert 'missing their details' in scheduled.error_message


def test_complete_expenses_keep_their_signed_amounts_through_export_and_import(client, user, auth_headers):
    vehicle = Vehicle(user_id=user.id, name='Car')
    db.session.add(vehicle)
    db.session.flush()
    db.session.add_all([
        FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=date(2025, 5, 1), amount=AMOUNT, total_price=AMOUNT),
        ServiceEntry(user_id=user.id, vehicle_id=vehicle.id, date=date(2025, 5, 2), amount=Decimal('-20'), title='Refund'),
    ])
    destination = User(username='destination', email='destination@example.invalid', is_active=True)
    destination.set_password('TestOnlyPassword123!')
    db.session.add(destination)
    db.session.commit()

    exported = client.post(EXPORT_URL, headers=auth_headers(user.id), json={'format': 'json'})
    restored = client.post(IMPORT_URL, headers=auth_headers(destination.id),
                           data={'file': (BytesIO(exported.data), 'backup.json')})

    assert (exported.status_code, restored.status_code) == (200, 200), restored.json
    assert scan_records()['issues'] == []
    assert sorted(entry.amount for entry in Entry.query.filter_by(user_id=destination.id)) == [Decimal('-20'), AMOUNT]
    assert len(json.loads(exported.data)['vehicles'][0]['fuel_entries']) == 1
