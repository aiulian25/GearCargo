"""FIX-142: the footer's Open App and Manage Notifications go to the same host as the message body."""
import re
from types import SimpleNamespace

import pytest

from app import db, mail
from app.models import User
from app.services import email_service
from app.services.email_service import EmailService
from app.services.scheduled_effects import deliver

APP_URL = 'https://shared.example.test'
ADMIN_DOMAIN = 'console.example.test'
USER_DOMAIN = 'garage.example.test'
LINK = re.compile(r'href="(https?://[^/"]+)')


@pytest.fixture()
def sent(app, monkeypatch):
    app.config.update(MAIL_ENABLED=True, APP_URL=APP_URL, ADMIN_DOMAIN=ADMIN_DOMAIN, USER_DOMAIN=USER_DOMAIN)
    messages = []
    monkeypatch.setattr(mail, 'send', messages.append)
    with app.app_context():
        yield messages


def _account(is_admin):
    name = 'boss' if is_admin else 'driver'
    account = User(username=name, email=f'{name}@example.test', is_active=True, is_admin=is_admin,
                   notifications_enabled=True)
    account.set_password('StrongPass123!')
    db.session.add(account)
    db.session.commit()
    return account


def _hosts(message):
    return set(LINK.findall(message.html))


def _footer(message):
    return re.findall(r'href="([^"]+)">(?:Open App|Manage Notifications)</a>', message.html)


MESSAGES = {
    'daily': lambda account: EmailService.send_alert_notification(
        account, [{'title': 'MOT', 'vehicle_name': 'Car', 'due_date': '2027-01-10', 'days_until': 9}]),
    'weekly': lambda account: EmailService.send_weekly_report(account, {}, []),
    'monthly': lambda account: EmailService.send_monthly_report(account, 1, 2027, {}, [], []),
    'test': EmailService.send_test_email,
    'verification': lambda account: email_service.email_verification_service.send_verification_email(account, 'token'),
}


@pytest.mark.parametrize('kind', MESSAGES)
@pytest.mark.parametrize('is_admin, host', [(True, ADMIN_DOMAIN), (False, USER_DOMAIN)])
def test_every_link_in_a_message_goes_to_the_recipients_host(sent, kind, is_admin, host):
    assert MESSAGES[kind](_account(is_admin)) is True
    (message,) = sent
    assert _footer(message), message.html
    assert _hosts(message) == {f'https://{host}'}


def test_a_message_queued_before_the_fix_takes_the_accounts_host(sent):
    account = _account(True)
    queued = {'to': account.email, 'subject': 'Daily alerts', 'content_html': '<p>Due soon</p>'}
    assert deliver(SimpleNamespace(kind='email', job_name='send_daily_alerts'), queued, account) is True
    assert _hosts(sent[0]) == {f'https://{ADMIN_DOMAIN}'}


@pytest.mark.parametrize('is_admin', [True, False])
def test_one_host_serves_everyone_when_no_split_is_configured(app, sent, is_admin):
    app.config.update(ADMIN_DOMAIN='', USER_DOMAIN='')
    assert EmailService.send_test_email(_account(is_admin)) is True
    assert _hosts(sent[0]) == {APP_URL}


def test_an_address_with_no_account_keeps_the_app_address(sent):
    assert EmailService.send_email(to='someone@example.test', subject='Hello', content_html='<p>Hi</p>') is True
    assert _hosts(sent[0]) == {APP_URL}


# FIX-143: the test message checks delivery and promises no alert, whatever the account has turned off.
@pytest.mark.parametrize('choices', [
    {'alerts_paused': True, 'email_insurance_alerts': False, 'email_tax_alerts': False, 'email_service_alerts': False},
    {'alerts_paused': False, 'email_insurance_alerts': True, 'email_tax_alerts': False, 'email_service_alerts': True},
    {'alerts_paused': False, 'email_insurance_alerts': True, 'email_tax_alerts': True, 'email_service_alerts': True},
])
def test_the_test_message_checks_delivery_without_promising_alerts(sent, choices):
    account = _account(False)
    for field, value in choices.items():
        setattr(account, field, value)
    db.session.commit()

    assert EmailService.send_test_email(account) is True

    html = sent[0].html
    assert 'reaches this address' in html and 'Email delivery: OK' in html
    for promise in ('You will receive alerts for', 'Insurance expiry reminders', 'Road tax due dates'):
        assert promise not in html
    db.session.refresh(account)
    assert {field: getattr(account, field) for field in choices} == choices
