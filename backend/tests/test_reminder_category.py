"""FIX-009: the category chosen in the main Add Reminder form is stored, listed and repeated."""
import pytest

from app import db
from app.models import Reminder
from tests.test_attachment_parent_consistency import car
from tests.test_mutation_retries import operation

GLOBAL_FORM_TYPES = ['service', 'oil_change', 'insurance', 'road_tax', 'inspection', 'tire_rotation', 'custom']
DEFAULT_TYPE = 'custom'
TITLE = 'Same title for every category'


def create(client, auth, vehicle, **fields):
    body = {'title': TITLE, 'vehicle_id': vehicle.id, 'due_date': '2027-03-01', **fields}
    response = client.post('/api/reminders', headers=operation(auth), json=body)
    assert response.status_code == 201, response.json
    return response.json['reminder']


@pytest.mark.parametrize('chosen', GLOBAL_FORM_TYPES)
def test_each_choice_survives_save_list_read_and_repeat(client, user, auth_headers, chosen):
    auth = auth_headers(user.id)
    vehicle = car(user)
    saved = create(client, auth, vehicle, reminder_type=chosen, repeat_interval='1_month')
    assert (saved['reminder_type'], saved['title']) == (chosen, TITLE)

    listed = client.get(f'/api/reminders?vehicle_id={vehicle.id}', headers=auth).json['reminders']
    assert [item['reminder_type'] for item in listed] == [chosen]
    assert client.get(f'/api/reminders/{saved["id"]}', headers=auth).json['reminder_type'] == chosen

    edited = client.put(f'/api/reminders/{saved["id"]}', headers=operation(auth, saved['revision']),
                        json={'title': 'Edited title', 'reminder_type': chosen})
    assert edited.status_code == 200 and edited.json['reminder']['reminder_type'] == chosen

    done = client.post(f'/api/reminders/{saved["id"]}/complete',
                       headers=operation(auth, edited.json['reminder']['revision']), json={})
    assert done.status_code == 200, done.json
    db.session.expire_all()
    following = Reminder.query.filter_by(completed=False).one()
    assert following.id != saved['id'] and following.reminder_type == chosen


@pytest.mark.parametrize('legacy, stored', [
    ('service', 'service'), ('oil_change', 'oil_change'), ('insurance', 'insurance'), ('tax', 'road_tax'),
    ('inspection', 'inspection'), ('tire_rotation', 'tire_rotation'), ('custom', 'custom'),
    ('something-else', DEFAULT_TYPE), (7, DEFAULT_TYPE), (None, DEFAULT_TYPE),
])
def test_a_request_queued_by_the_older_form_keeps_its_choice(client, user, auth_headers, legacy, stored):
    saved = create(client, auth_headers(user.id), car(user), type=legacy)
    assert saved['reminder_type'] == stored


def test_the_explicit_field_wins_and_no_field_means_custom(client, user, auth_headers):
    auth = auth_headers(user.id)
    vehicle = car(user)
    assert create(client, auth, vehicle, reminder_type='insurance', type='service')['reminder_type'] == 'insurance'
    assert create(client, auth, vehicle)['reminder_type'] == DEFAULT_TYPE


def test_an_existing_custom_reminder_is_not_recategorised_from_its_title(client, user, auth_headers):
    auth = auth_headers(user.id)
    earlier = create(client, auth, car(user), title='Road Tax')
    assert earlier['reminder_type'] == DEFAULT_TYPE
    edited = client.put(f'/api/reminders/{earlier["id"]}', headers=operation(auth, earlier['revision']),
                        json={'title': 'Road Tax 2027'})
    assert edited.json['reminder']['reminder_type'] == DEFAULT_TYPE
