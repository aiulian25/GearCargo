"""FIX-013: a Monthly Permit saved by the app's own form appears in Due and Expiring."""
from datetime import timedelta

import pytest

from app import db
from app.models import Attachment, ParkingEntry, Vehicle
from app.utils.timeutils import utc_today
from tests.test_mutation_retries import car, operation
from tests.test_receipt_review_links import receipt

WINDOW_DAYS = 30
TOMORROW = 1
PERMIT_SPELLINGS = ['monthly', 'permit']


def day(offset):
    return (utc_today() + timedelta(days=offset)).isoformat()


def save(client, auth, vehicle, parking_type, expires_in, location='Residents zone B', **extra):
    body = {'vehicle_id': vehicle.id, 'date': day(0), 'amount': 40, 'currency': 'EUR', 'parking_type': parking_type,
            'location': location, **({'permit_valid_until': day(expires_in)} if expires_in is not None else {}), **extra}
    response = client.post('/api/parking', headers=operation(auth), json=body)
    assert response.status_code == 201, response.json
    return response.json['entry']


def due_parking(client, auth):
    items = client.get(f'/api/due?days={WINDOW_DAYS}', headers=auth).json['items']
    return [(item['ref_id'], item['due_date']) for item in items if item['kind'] == 'parking']


@pytest.mark.parametrize('spelling', PERMIT_SPELLINGS)
def test_a_saved_permit_with_an_imminent_expiry_is_due(client, user, auth_headers, spelling):
    auth = auth_headers(user.id)
    entry = save(client, auth, car(user), spelling, TOMORROW)
    assert due_parking(client, auth) == [(entry['id'], day(TOMORROW))]
    listed = client.get('/api/parking/permits', headers=auth).json['permits']
    assert [item['id'] for item in listed] == [entry['id']]


@pytest.mark.parametrize('spelling', PERMIT_SPELLINGS)
def test_a_permit_saved_from_a_reviewed_receipt_is_due_too(client, user, auth_headers, spelling):
    auth = auth_headers(user.id)
    vehicle = car(user)
    document = db.session.get(Attachment, receipt(user.id, vehicle.id))
    db.session.commit()
    entry = save(client, auth, vehicle, spelling, TOMORROW,
                 receipt_attachment_id=document.id, receipt_revision=document.revision)
    assert [item['id'] for item in entry['attachments']] == [document.id]
    assert due_parking(client, auth) == [(entry['id'], day(TOMORROW))]


@pytest.mark.parametrize('older, newer', [('permit', 'monthly'), ('monthly', 'permit'), ('monthly', 'monthly')])
def test_a_renewal_supersedes_the_earlier_permit_whatever_its_spelling(client, user, auth_headers, older, newer):
    auth = auth_headers(user.id)
    vehicle = car(user)
    save(client, auth, vehicle, older, TOMORROW)
    assert len(due_parking(client, auth)) == 1

    renewal = save(client, auth, vehicle, newer, 20)
    assert due_parking(client, auth) == [(renewal['id'], day(20))]

    # A renewal that runs past the window leaves nothing due for the series.
    save(client, auth, vehicle, newer, WINDOW_DAYS + 30)
    assert due_parking(client, auth) == []


def test_separate_permits_each_have_their_own_item(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle, second = car(user), car(user)
    home = save(client, auth, vehicle, 'monthly', 5, location='Home street')
    work = save(client, auth, vehicle, 'permit', 6, location='Office car park')
    other = save(client, auth, second, 'monthly', 7, location='Home street')
    assert sorted(due_parking(client, auth)) == sorted(
        [(home['id'], day(5)), (work['id'], day(6)), (other['id'], day(7))])


def test_ordinary_parking_a_fine_and_a_permit_without_an_expiry_are_not_permits(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle = car(user)
    save(client, auth, vehicle, 'monthly', None)
    stale = save(client, auth, vehicle, 'hourly', None, location='Station')
    row = db.session.get(ParkingEntry, stale['id'])
    row.permit_expires = utc_today() + timedelta(days=TOMORROW)   # a field left behind by an earlier edit
    db.session.commit()
    assert due_parking(client, auth) == []


def test_archiving_the_vehicle_and_dismissing_the_item_hide_it(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle = car(user)
    entry = save(client, auth, vehicle, 'monthly', TOMORROW)
    dismissed = client.post('/api/due/dismiss', headers=auth, json={'kind': 'parking', 'ref_id': entry['id']})
    assert dismissed.status_code == 200, dismissed.json
    assert due_parking(client, auth) == []
    assert client.post('/api/due/undismiss', headers=auth, json={'kind': 'parking', 'ref_id': entry['id']}).status_code == 200
    assert len(due_parking(client, auth)) == 1

    db.session.get(Vehicle, vehicle.id).archived = True
    db.session.commit()
    assert due_parking(client, auth) == []
