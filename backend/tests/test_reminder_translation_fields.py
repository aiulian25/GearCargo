"""FIX-028: the per-language reminder text fields are retired — not written, not read, kept in backups."""
from datetime import date

import pytest

from app import db
from app.models import Reminder
from app.services.backup_schema import export_user_data
from tests.test_attachment_parent_consistency import car
from tests.test_mutation_retries import operation
from tests.test_reminder_category import create

TITLES = {'ro': 'Titlu', 'es': 'Título'}
DESCRIPTIONS = {'ro': 'Descriere'}
RETIRED = {'title_translations': TITLES, 'description_translations': DESCRIPTIONS}


def stored(reminder_id):
    db.session.expire_all()
    return db.session.get(Reminder, reminder_id)


def test_a_new_reminder_does_not_store_the_retired_fields(client, user, auth_headers):
    created = create(client, auth_headers(user.id), car(user), title='Title', **RETIRED)
    assert created['title'] == 'Title'
    assert 'title_translations' not in created and 'description_translations' not in created
    reminder = stored(created['id'])
    assert reminder.title_translations is None and reminder.description_translations is None


@pytest.mark.parametrize('language', ['ro', 'de'])
def test_the_text_is_shown_as_typed_whatever_the_account_language(client, user, auth_headers, language):
    auth = auth_headers(user.id)
    created = create(client, auth, car(user), title='Title', description='As typed', **RETIRED)
    user.language = language
    db.session.commit()
    detail = client.get(f"/api/reminders/{created['id']}", headers=auth).get_json()
    reminder = detail.get('reminder', detail)
    assert (reminder['title'], reminder['description']) == ('Title', 'As typed')


def test_an_edit_keeps_what_is_stored_and_ignores_new_values(client, user, auth_headers):
    auth = auth_headers(user.id)
    created = create(client, auth, car(user), title='Title')
    reminder = stored(created['id'])
    reminder.title_translations = {'ro': 'Vechi'}
    db.session.commit()

    response = client.put(f"/api/reminders/{created['id']}", headers=operation(auth, stored(created['id']).revision),
                          json={'title': 'Edited', **RETIRED, 'description_translations': {}})
    assert response.status_code == 200, response.get_json()
    reminder = stored(created['id'])
    assert reminder.title == 'Edited'
    assert reminder.title_translations == {'ro': 'Vechi'} and reminder.description_translations is None


def test_values_already_stored_still_travel_in_a_backup(app, user):
    vehicle = car(user)
    reminder = Reminder(user_id=user.id, vehicle_id=vehicle.id, title='Title', reminder_type='custom', due_date=date(2027, 3, 1),
                        title_translations=TITLES, description_translations=DESCRIPTIONS)
    db.session.add(reminder)
    db.session.commit()
    [exported] = export_user_data(user)['reminders']
    assert exported['title_translations'] == TITLES and exported['description_translations'] == DESCRIPTIONS
