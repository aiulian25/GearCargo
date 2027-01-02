"""FIX-253: a queued wear or warranty warning is checked against its record when it is delivered."""
from datetime import timedelta

import pytest

import app.routes.push as push_mod
from app import db
from app.models import ConsumableEntry, ServiceEntry, User, Vehicle
from app.services import check_consumables_due, check_warranty_expiry
from app.services.scheduled_effects import deliver
from app.utils.timeutils import utc_today


class QueuedPush:
    kind = 'push'
    job_name = 'check_warranty_expiry'


@pytest.fixture
def records(user):
    """A worn battery (1,400 of 1,000 km) and a service warranty lapsing in 12 days."""
    vehicle = Vehicle(user_id=user.id, name='Focus', make='Ford', model='Focus', current_mileage=1500)
    db.session.add(vehicle)
    db.session.commit()
    part = ConsumableEntry(user_id=user.id, vehicle_id=vehicle.id, date=utc_today(), consumable_type='battery',
                           install_odometer=100, odometer=100, expected_lifespan_km=1000, amount=120)
    service = ServiceEntry(user_id=user.id, vehicle_id=vehicle.id, date=utc_today(), title='Brakes', amount=200,
                           warranty_expires=utc_today() + timedelta(days=12))
    db.session.add_all([part, service])
    db.session.commit()
    return {'vehicle': vehicle.id, 'part': part.id, 'service': service.id}


@pytest.fixture
def queued(app, records, monkeypatch):
    """The payloads the producers queue, captured instead of stored."""
    payloads = {}
    monkeypatch.setattr(push_mod, 'send_push_to_user', lambda user_id, title, body, data=None, tag=None:
                        payloads.setdefault(data['type'], {'title': title, 'body': body, 'data': data, 'tag': tag}) and 1)
    check_consumables_due(app)
    check_warranty_expiry(app)
    assert set(payloads) == {'consumable_due', 'warranty_expiry'}
    return payloads


def delivered(user, payload, monkeypatch):
    sent = []
    monkeypatch.setattr(push_mod, 'send_push_to_user', lambda user_id, **kwargs: sent.append(kwargs) or 1)
    db.session.expire_all()
    result = deliver(QueuedPush(), payload, db.session.get(User, user.id))
    return result, sent


@pytest.mark.parametrize('kind', ['consumable_due', 'warranty_expiry'])
def test_a_still_due_warning_is_sent_with_its_current_text(user, queued, monkeypatch, kind):
    result, sent = delivered(user, {**queued[kind], 'body': 'old text'}, monkeypatch)

    assert result is True and sent[0]['body'] != 'old text'
    assert ('140% worn' if kind == 'consumable_due' else 'expires in 12 day(s)') in sent[0]['body']


def test_a_part_whose_life_was_extended_is_not_warned(user, records, queued, monkeypatch):
    db.session.get(ConsumableEntry, records['part']).expected_lifespan_km = 50000
    db.session.commit()

    assert delivered(user, queued['consumable_due'], monkeypatch) == (None, [])


def test_a_renewed_warranty_is_not_warned(user, records, queued, monkeypatch):
    db.session.get(ServiceEntry, records['service']).warranty_expires = utc_today() + timedelta(days=365)
    db.session.commit()

    assert delivered(user, queued['warranty_expiry'], monkeypatch) == (None, [])


@pytest.mark.parametrize(('kind', 'model', 'key'), [('consumable_due', ConsumableEntry, 'part'), ('warranty_expiry', ServiceEntry, 'service')])
def test_a_deleted_record_is_not_warned(user, records, queued, monkeypatch, kind, model, key):
    db.session.delete(db.session.get(model, records[key]))
    db.session.commit()

    assert delivered(user, queued[kind], monkeypatch) == (None, [])


@pytest.mark.parametrize('kind', ['consumable_due', 'warranty_expiry'])
def test_an_archived_vehicle_is_not_warned(user, records, queued, monkeypatch, kind):
    db.session.get(Vehicle, records['vehicle']).archived = True
    db.session.commit()

    assert delivered(user, queued[kind], monkeypatch) == (None, [])
