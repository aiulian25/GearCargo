"""FIX-046: a migrated database accepts a reminder without a vehicle, as a model-created one does."""
from datetime import timedelta

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import inspect, text

from app import db
from app.models import Reminder, Vehicle
from app.utils.timeutils import utc_today
from tests.test_backup_inspections import _migration

MIGRATION = 'f06c_standalone_reminders'
TOMORROW = (utc_today() + timedelta(days=1)).isoformat()


def vehicle_column(connection):
    return next(column for column in inspect(connection).get_columns('reminders') if column['name'] == 'vehicle_id')


def links_to_vehicles(connection):
    return any(key['referred_table'] == 'vehicles' and key['constrained_columns'] == ['vehicle_id']
               for key in inspect(connection).get_foreign_keys('reminders'))


def migrate(step):
    migration = _migration(MIGRATION)
    db.session.remove()
    with db.engine.begin() as connection:
        migration.op = Operations(MigrationContext.configure(connection))
        getattr(migration, step)()
        return vehicle_column(connection)['nullable'], links_to_vehicles(connection)


def test_the_upgrade_allows_standalone_reminders_and_keeps_existing_links(client, user, auth_headers):
    vehicle = Vehicle(user_id=user.id, name='Daily', make='Acme', model='Road', current_mileage=1000, distance_unit='km')
    db.session.add(vehicle)
    db.session.commit()
    vehicle_id = vehicle.id
    headers = auth_headers(user.id)
    linked = client.post('/api/reminders', headers=headers, json={'title': 'Linked', 'due_date': TOMORROW, 'vehicle_id': vehicle_id})
    assert linked.status_code == 201

    assert migrate('downgrade') == (False, True)
    assert migrate('upgrade') == (True, True)

    omitted = client.post('/api/reminders', headers=headers, json={'title': 'Omitted', 'due_date': TOMORROW})
    explicit = client.post('/api/reminders', headers=headers, json={'title': 'Null', 'due_date': TOMORROW, 'vehicle_id': None})
    unknown = client.post('/api/reminders', headers=headers, json={'title': 'Unknown', 'due_date': TOMORROW, 'vehicle_id': 999999})
    again = client.post('/api/reminders', headers=headers, json={'title': 'Linked again', 'due_date': TOMORROW, 'vehicle_id': vehicle_id})
    assert [omitted.status_code, explicit.status_code, unknown.status_code, again.status_code] == [201, 201, 404, 201]
    stored = {row.title: row.vehicle_id for row in Reminder.query.all()}
    assert stored == {'Linked': vehicle_id, 'Omitted': None, 'Null': None, 'Linked again': vehicle_id}


def test_the_downgrade_refuses_while_a_standalone_reminder_exists(client, user, auth_headers):
    created = client.post('/api/reminders', headers=auth_headers(user.id), json={'title': 'Standalone', 'due_date': TOMORROW})
    assert created.status_code == 201

    with pytest.raises(RuntimeError, match='without a vehicle'):
        migrate('downgrade')

    with db.engine.connect() as connection:
        assert vehicle_column(connection)['nullable'] is True
        assert connection.execute(text('SELECT title FROM reminders WHERE vehicle_id IS NULL')).scalars().all() == ['Standalone']
