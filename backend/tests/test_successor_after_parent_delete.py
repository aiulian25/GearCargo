"""FIX-216: deleting a recurring parent leaves its successor with no parent, and exports still pass.

The suite's SQLite runs leave foreign keys unenforced, so ON DELETE SET NULL does not run there; production
uses PostgreSQL, which enforces it. These tests enforce constraints on SQLite too, so both engines take the
deployed path.
"""
from datetime import date

import pytest
from sqlalchemy import event

from app import db
from app.models import Reminder, Todo
from tests.test_appointments import car  # noqa: F401  (fixture)


@pytest.fixture()
def enforced_foreign_keys(app):
    with app.app_context():
        engine = db.engine
    if engine.dialect.name != 'sqlite':
        yield
        return

    def enforce(connection, _record):
        cursor = connection.cursor()
        cursor.execute('PRAGMA foreign_keys=ON')
        cursor.close()

    event.listen(engine, 'connect', enforce)
    engine.dispose()
    yield
    event.remove(engine, 'connect', enforce)
    engine.dispose()


@pytest.mark.parametrize('model, collection', [(Todo, 'todos'), (Reminder, 'reminders')])
def test_a_successor_survives_its_deleted_parent_and_exports(enforced_foreign_keys, client, user, car,  # noqa: F811
                                                             auth_headers, model, collection):
    headers = auth_headers(user.id)
    parent = model(user_id=user.id, vehicle_id=car.id, title='Weekly wash', due_date=date(2026, 1, 1),
                   recurring=True, frequency='weekly', completed=True)
    db.session.add(parent)
    db.session.flush()
    successor = model(user_id=user.id, vehicle_id=car.id, title='Weekly wash', due_date=date(2026, 1, 8),
                      recurring=True, frequency='weekly', completed_from_id=parent.id)
    db.session.add(successor)
    db.session.commit()
    parent_id, successor_id = parent.id, successor.id
    for kind in ('json', 'zip'):
        assert client.post('/api/backup/export', json={'format': kind}, headers=headers).status_code == 200

    deleted = client.delete(f'/api/{collection}/{parent_id}', headers=headers)

    assert deleted.status_code == 200, deleted.get_json()
    db.session.expire_all()
    assert db.session.get(model, parent_id) is None
    survivor = db.session.get(model, successor_id)
    assert survivor is not None and survivor.completed_from_id is None
    for kind in ('json', 'zip'):
        exported = client.post('/api/backup/export', json={'format': kind}, headers=headers)
        assert exported.status_code == 200, exported.get_json()
