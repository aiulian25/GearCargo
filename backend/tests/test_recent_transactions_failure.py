"""FIX-174: a failed policy read fails the recent transactions read instead of answering an empty feed."""
from datetime import timedelta

import pytest
from sqlalchemy import event

from app import db
from app.models import InsurancePolicy, ServiceEntry, Vehicle
from app.utils.timeutils import utc_today

URL = '/api/vehicles/recent-transactions'


@pytest.fixture()
def garage(user):
    vehicle = Vehicle(user_id=user.id, name='Car')
    db.session.add(vehicle)
    db.session.flush()
    db.session.add(InsurancePolicy(user_id=user.id, vehicle_id=vehicle.id, provider='Insurer', premium=30,
                                   currency='GBP', start_date=utc_today() - timedelta(days=10),
                                   end_date=utc_today() + timedelta(days=355)))
    db.session.commit()
    return vehicle.id


def _failing_policy_reads():
    def refuse(conn, cursor, statement, *rest):
        if statement.lstrip().upper().startswith('SELECT') and 'FROM insurance_policies' in statement:
            raise RuntimeError('policy read failed')
    event.listen(db.engine, 'before_cursor_execute', refuse)
    return lambda: event.remove(db.engine, 'before_cursor_execute', refuse)


def test_a_failed_policy_read_is_not_an_empty_feed(app, client, user, auth_headers, garage):
    headers = auth_headers(user.id)
    stop = _failing_policy_reads()
    app.config['PROPAGATE_EXCEPTIONS'] = False
    try:
        failed = client.get(URL, headers=headers)
    finally:
        stop()
        app.config['PROPAGATE_EXCEPTIONS'] = None
    assert failed.status_code == 500

    recovered = client.get(URL, headers=headers).json['transactions']
    assert [row['type'] for row in recovered] == ['insurance']


def test_mixed_and_empty_feeds_still_answer(client, user, auth_headers, garage):
    headers = auth_headers(user.id)
    db.session.add(ServiceEntry(user_id=user.id, vehicle_id=garage, date=utc_today(), title='Oil', amount=80, currency='GBP',
                                service_type='oil_change'))
    db.session.commit()
    assert [row['type'] for row in client.get(URL, headers=headers).json['transactions']] == ['service', 'insurance']

    for row in [*ServiceEntry.query.all(), *InsurancePolicy.query.all()]:
        db.session.delete(row)
    db.session.commit()
    assert client.get(URL, headers=headers).json['transactions'] == []


# FIX-181: a smaller limit gives the start of a larger one, with equal days, mixed sources and fine instants.
def test_a_smaller_limit_is_the_start_of_a_larger_one(client, user, auth_headers, garage):
    from datetime import datetime
    headers = auth_headers(user.id)
    day = utc_today()
    for number in range(1, 7):
        db.session.add(ServiceEntry(user_id=user.id, vehicle_id=garage, date=day, title=f'Service {number}', amount=10,
                                    currency='GBP', service_type='oil_change',
                                    created_at=datetime(2026, 1, 1, 12, 6 - number)))
    db.session.add(ServiceEntry(user_id=user.id, vehicle_id=garage, date=day, title='Late service', amount=10,
                                currency='GBP', service_type='oil_change', created_at=datetime(2026, 1, 1, 12, 14)))
    policy = InsurancePolicy.query.one()
    policy.start_date, policy.created_at = day, datetime(2026, 1, 1, 12, 14, 0, 900000)
    db.session.commit()

    feeds = {limit: [(row['type'], row['title']) for row in
                     client.get(f'{URL}?limit={limit}', headers=headers).json['transactions']] for limit in range(1, 9)}

    assert feeds[8][:3] == [('insurance', 'Insurer'), ('service', 'Late service'), ('service', 'Service 1')]
    for limit in range(1, 8):
        assert feeds[limit] == feeds[8][:limit], limit
