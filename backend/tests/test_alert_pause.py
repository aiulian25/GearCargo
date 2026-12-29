"""FIX-011: the e-mail switch stops e-mail only; "pause all alerts" stops both channels.

Push follows each device's own subscription. An account that had the e-mail
switch off before the split stays paused until its owner resumes alerts.
"""
from datetime import date, timedelta

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import inspect, text

from app import db
from app.models import Reminder, User
from app.routes.backup import gather_user_data
from app.services import reminder_delivery, scheduled_effects
from app.services.backup_notices import EXTERNAL_COPY_FAILED, _send
from tests.test_backup_inspections import _migration
from tests.test_unsubscribe_confirmation import UNSUBSCRIBE_PATH

MIGRATION = 'f06b_alerts_paused'
NOW = __import__('datetime').datetime(2027, 1, 10, 9, 0)
PUSH_PAYLOAD = {'title': 'Due', 'body': 'Road tax', 'data': {'type': 'tax'}, 'tag': 'tax'}
PREFERENCES = [
    pytest.param(True, False, id='everything on'),
    pytest.param(False, False, id='e-mail off'),
    pytest.param(True, True, id='paused'),
    pytest.param(False, True, id='e-mail off and paused'),
]


def choose(user, email_on, paused):
    user.notifications_enabled, user.alerts_paused = email_on, paused
    user.email_reminder_alerts = True
    db.session.commit()
    return user


def due_reminder(user):
    reminder = Reminder(user_id=user.id, title='Renew permit', due_date=date(2027, 1, 10), notify_days_before=0,
                        notify_push=True, notify_email=True)
    db.session.add(reminder)
    db.session.commit()
    return reminder


class Effect:
    def __init__(self, kind, job_name='send_daily_alerts'):
        self.kind, self.job_name = kind, job_name


@pytest.mark.parametrize('email_on, paused', PREFERENCES)
def test_reminder_channels_follow_their_own_switch(app, user, email_on, paused):
    app.config['MAIL_ENABLED'] = True
    choose(user, email_on, paused)
    reminder = due_reminder(user)

    def goes_out(channel):
        return bool(reminder_delivery.eligibility(reminder, user, NOW, 'date')
                    and reminder_delivery.channel_enabled(reminder, user, channel, app))

    assert goes_out('push') is (not paused)
    assert goes_out('email') is (email_on and not paused)


@pytest.mark.parametrize('email_on, paused', PREFERENCES)
def test_a_queued_notice_is_checked_again_when_it_is_delivered(app, user, monkeypatch, email_on, paused):
    choose(user, email_on, paused)
    sent = []
    monkeypatch.setattr('app.routes.push.send_push_to_user', lambda user_id, **message: sent.append('push') or 1)
    monkeypatch.setattr('app.services.email_service.EmailService.send_email',
                        staticmethod(lambda **message: sent.append('email') or True))
    address = user.get_effective_notification_email()

    pushed = scheduled_effects.deliver(Effect('push'), dict(PUSH_PAYLOAD), user)
    mailed = scheduled_effects.deliver(
        Effect('email'), {'to': address, 'subject': 'Daily alerts', 'html_content': '<p>due</p>'}, user)

    # None cancels the queued notice for good; it is not retried after the switch changes back.
    assert pushed is (None if paused else True)
    assert mailed is (True if email_on and not paused else None)
    assert sent == [channel for channel, wanted in (('push', not paused), ('email', email_on and not paused)) if wanted]


@pytest.mark.parametrize('email_on, paused', PREFERENCES)
def test_backup_notices_and_the_daily_digest_follow_the_same_rule(app, user, sent_pushes, email_on, paused):
    choose(user, email_on, paused)
    _send(user, EXTERNAL_COPY_FAILED)
    assert len(sent_pushes) == (0 if paused else 1)
    digest_recipients = User.query.filter(User.is_active == True, User.notifications_enabled == True,  # noqa: E712
                                          User.alerts_paused == False).count()  # noqa: E712
    assert digest_recipients == (1 if email_on and not paused else 0)
    assert user.receives_email_alerts is (email_on and not paused)


def test_the_unsubscribe_link_stops_email_and_leaves_push_alone(app, client, user):
    choose(user, True, False)
    user.notification_email_verified = True
    token = user.generate_unsubscribe_token()
    db.session.commit()

    assert client.post(f'{UNSUBSCRIBE_PATH}?token={token}').status_code == 200

    db.session.expire_all()
    reminder = due_reminder(user)
    assert (user.notifications_enabled, user.alerts_paused) == (False, False)
    assert reminder_delivery.eligibility(reminder, user, NOW, 'date')
    assert reminder_delivery.channel_enabled(reminder, user, 'push', app)


@pytest.mark.parametrize('mail_server', [True, False], ids=['mail server', 'no mail server'])
def test_alerts_can_be_paused_and_resumed_with_or_without_a_mail_server(app, client, user, auth_headers, mail_server):
    app.config['MAIL_ENABLED'] = mail_server
    choose(user, False, True)  # what an account muted before the split looks like
    auth = auth_headers(user.id)
    assert client.get('/api/auth/email/settings', headers=auth).json['alerts_paused'] is True

    resumed = client.put('/api/auth/me', headers=auth, json={'alerts_paused': False})
    assert resumed.status_code == 200, resumed.json
    reloaded = client.get('/api/auth/email/settings', headers=auth).json
    # Resuming alerts brings push back; e-mail stays off until its own switch is used.
    assert (reloaded['alerts_paused'], reloaded['notifications_enabled']) == (False, False)

    assert client.put('/api/auth/me', headers=auth, json={'alerts_paused': True}).status_code == 200
    assert client.get('/api/auth/email/settings', headers=auth).json['alerts_paused'] is True
    for invalid in (None, 'yes', 1):
        refused = client.put('/api/auth/me', headers=auth, json={'alerts_paused': invalid})
        assert refused.status_code == 400 and refused.json['field'] == 'alerts_paused'
    db.session.expire_all()
    assert db.session.get(User, user.id).alerts_paused is True


def test_the_pause_is_not_carried_by_a_personal_backup(app, user):
    choose(user, True, True)
    exported = gather_user_data(user, False)
    assert 'alerts_paused' not in str(exported)


def test_migration_keeps_previously_muted_accounts_quiet(app, user):
    migration = _migration(MIGRATION)
    muted = User(username='muted', email='muted@example.invalid', notifications_enabled=False)
    unset = User(username='unset', email='unset@example.invalid', notifications_enabled=None)
    for account in (muted, unset):
        account.set_password('Unbreached-Passphrase-4821')
        db.session.add(account)
    user.notifications_enabled = True
    db.session.commit()
    ids = {'on': user.id, 'muted': muted.id, 'unset': unset.id}
    db.session.remove()

    def stored(connection):
        rows = connection.execute(text('SELECT id, notifications_enabled, alerts_paused FROM users')).all()
        by_id = {row[0]: (None if row[1] is None else bool(row[1]), bool(row[2])) for row in rows}
        return {name: by_id[account_id] for name, account_id in ids.items()}

    with db.engine.begin() as connection:
        migration.op = Operations(MigrationContext.configure(connection))
        migration.downgrade()
        assert 'alerts_paused' not in {column['name'] for column in inspect(connection).get_columns('users')}
        migration.upgrade()
        assert {column['name'] for column in inspect(connection).get_columns('users')} == set(inspect(User).columns.keys())
        assert stored(connection) == {'on': (True, False), 'muted': (False, True), 'unset': (True, False)}

        # Going back, an account paused since then is muted the only way the earlier release knows.
        connection.execute(text('UPDATE users SET alerts_paused = :paused WHERE id = :id'), {'paused': True, 'id': ids['on']})
        migration.downgrade()
        assert connection.execute(text('SELECT notifications_enabled FROM users WHERE id = :id'),
                                  {'id': ids['on']}).scalar() in (False, 0)
        migration.upgrade()
