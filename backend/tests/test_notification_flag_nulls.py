"""FIX-141: a notification switch is shown as the jobs read it, and is written only as true or false."""
import pytest

from app import db
from app.models import User

FLAGS = ['notifications_enabled', 'email_insurance_alerts', 'email_tax_alerts', 'email_service_alerts',
         'email_reminder_alerts', 'login_alerts_enabled', 'daily_alerts_enabled', 'weekly_report_enabled',
         'monthly_report_enabled']


def stored(user_id, flag):
    db.session.expire_all()
    return getattr(db.session.get(User, user_id), flag)


def shown(client, auth_headers, user, flag):
    # The profile as a save returns it, with the account's private settings.
    profile = client.put('/api/auth/me', headers=auth_headers(user.id), json={'timezone': 'UTC'}).get_json()['user']
    settings = client.get('/api/auth/email/settings', headers=auth_headers(user.id)).get_json()
    return profile[flag], settings[flag]


@pytest.mark.parametrize('flag', FLAGS)
def test_a_null_switch_is_refused_and_nothing_changes(client, user, auth_headers, flag):
    before = stored(user.id, flag)

    answer = client.put('/api/auth/me', headers=auth_headers(user.id), json={flag: None})

    assert answer.status_code == 400
    assert answer.get_json()['field'] == flag
    assert stored(user.id, flag) == before


@pytest.mark.parametrize('value', ['yes', 1, 0, 'false'])
def test_values_that_only_look_like_a_switch_are_refused(client, user, auth_headers, value):
    assert client.put('/api/auth/me', headers=auth_headers(user.id), json={'daily_alerts_enabled': value}).status_code == 400


@pytest.mark.parametrize('flag', FLAGS)
@pytest.mark.parametrize('value', [True, False])
def test_true_and_false_are_stored_and_shown(client, user, auth_headers, flag, value):
    assert client.put('/api/auth/me', headers=auth_headers(user.id), json={flag: value}).status_code == 200

    assert stored(user.id, flag) is value
    assert shown(client, auth_headers, user, flag) == (value, value)


@pytest.mark.parametrize('flag', FLAGS)
def test_an_older_null_is_shown_as_off_as_the_jobs_read_it(client, user, auth_headers, flag):
    setattr(user, flag, None)
    db.session.commit()

    assert shown(client, auth_headers, user, flag) == (False, False)
    assert stored(user.id, flag) is None


def test_a_profile_save_without_the_switches_leaves_them_alone(client, user, auth_headers):
    user.monthly_report_enabled = None
    db.session.commit()

    assert client.put('/api/auth/me', headers=auth_headers(user.id), json={'timezone': 'UTC'}).status_code == 200

    assert stored(user.id, 'monthly_report_enabled') is None
