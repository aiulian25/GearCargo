"""FIX-251: a one-time alert's flag is set only together with the alert being queued."""
from datetime import timedelta

import pytest

import app.routes.push as push_mod
from app import db
from app.models import ConsumableEntry, ServiceEntry, Vehicle
from app.services import check_consumables_due, check_warranty_expiry
from app.utils.timeutils import utc_today


@pytest.fixture
def due(user):
    """Two worn parts and a warranty about to lapse, each owed one alert."""
    vehicle = Vehicle(user_id=user.id, name='Focus', make='Ford', model='Focus', current_mileage=1200)
    db.session.add(vehicle)
    db.session.commit()
    parts = [ConsumableEntry(user_id=user.id, vehicle_id=vehicle.id, date=utc_today(), consumable_type=kind,
                             install_odometer=0, odometer=0, expected_lifespan_km=1000, amount=200)
             for kind in ('brake_pads', 'tire')]
    service = ServiceEntry(user_id=user.id, vehicle_id=vehicle.id, date=utc_today(), title='Brakes', amount=200,
                           warranty_expires=utc_today() + timedelta(days=12))
    db.session.add_all([*parts, service])
    db.session.commit()
    return [part.id for part in parts], service.id


@pytest.fixture
def queue(monkeypatch):
    """Stands in for queuing an alert; refuses the tags listed in `refused`."""
    state = {'queued': [], 'refused': set()}

    def queue_alert(user_id, title, body, data=None, tag=None):
        if tag in state['refused']:
            raise RuntimeError('insert into scheduled_effects refused')
        state['queued'].append(tag)
        return 1

    monkeypatch.setattr(push_mod, 'send_push_to_user', queue_alert)
    return state


def flags(model, ids, field):
    db.session.remove()
    return [getattr(db.session.get(model, row_id), field) for row_id in ids]


def test_a_part_whose_alert_was_refused_is_alerted_on_the_next_pass_and_only_once(app, due, queue):
    (first, second), _ = due
    queue['refused'] = {f'consumable-due-{first}'}

    check_consumables_due(app)

    assert flags(ConsumableEntry, [first, second], 'replace_notified') == [False, True]
    assert queue['queued'] == [f'consumable-due-{second}']

    queue['refused'] = set()
    check_consumables_due(app)
    check_consumables_due(app)

    assert flags(ConsumableEntry, [first, second], 'replace_notified') == [True, True]
    assert sorted(queue['queued']) == sorted([f'consumable-due-{first}', f'consumable-due-{second}'])


def test_a_warranty_whose_alert_was_refused_keeps_its_alert_owed(app, due, queue):
    _, service_id = due
    queue['refused'] = {f'warranty-service-{service_id}'}

    check_warranty_expiry(app)
    assert flags(ServiceEntry, [service_id], 'warranty_notified') == [False] and queue['queued'] == []

    queue['refused'] = set()
    check_warranty_expiry(app)
    check_warranty_expiry(app)

    assert flags(ServiceEntry, [service_id], 'warranty_notified') == [True]
    assert queue['queued'] == [f'warranty-service-{service_id}']


def test_a_refused_insert_in_the_real_queue_leaves_the_flag_unset_and_the_job_healthy(app, due, monkeypatch):
    from app.models import JobRun, ScheduledEffect
    from app.services import scheduled_effects
    from app.services.scheduler_ownership import run_due_job
    from app.services.scheduler_registry import JobDefinition
    (first, second), _ = due
    app.config['PROCESS_ROLE'] = 'scheduler'
    jobs = {'consumables': JobDefinition('consumables', check_consumables_due, seconds=60, start_after=-1)}
    real_enqueue = scheduled_effects.enqueue_effect
    state = {'refuse': True}

    def enqueue(kind, user_id, key, payload):
        if state['refuse'] and key == f'consumable-due-{first}':
            raise RuntimeError('insert into scheduled_effects refused')
        return real_enqueue(kind, user_id, key, payload)

    monkeypatch.setattr(scheduled_effects, 'enqueue_effect', enqueue)

    assert run_due_job(app, 'consumables', jobs)

    assert flags(ConsumableEntry, [first, second], 'replace_notified') == [False, True]
    assert ScheduledEffect.query.count() == 1 and db.session.get(JobRun, 'consumables').status == 'idle'

    state['refuse'] = False
    db.session.remove()
    with db.engine.begin() as connection:
        connection.execute(JobRun.__table__.update().values(next_due_at=utc_today() - timedelta(days=1)))
    assert run_due_job(app, 'consumables', jobs)

    assert flags(ConsumableEntry, [first, second], 'replace_notified') == [True, True]
    assert ScheduledEffect.query.count() == 2
