"""Each button in the sign-in alert e-mails opens the tab of the web app that does what it says.

They pointed at /settings/security. The app has no such page, so its catch-all route
sent the person to the dashboard instead of to the password and the sessions.
"""
import re

import pytest

from app.services.email_service import (
    EmailService,
    send_new_login_alert,
    send_suspicious_location_alert,
)

APP_ORIGIN = 'https://cars.example.org'
# The Profile page opens the tab named after the "#"; frontend/src/__tests__/accountSecurity.test.jsx
# holds the web app to the same two names.
PASSWORD_TAB_URL = f'{APP_ORIGIN}/settings/profile#password'
SECURITY_TAB_URL = f'{APP_ORIGIN}/settings/profile#security'
LINK_PATTERN = re.compile(r'href="([^"]*)"')

LOGIN_ADDRESS = '203.0.113.7'
SIGN_IN_LOCATION = {
    'country': 'Spain',
    'country_code': 'ES',
    'city': 'Madrid',
    'ip': LOGIN_ADDRESS,
    'isp': 'Example Networks',
}
NEW_DEVICE = {
    'user_agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
    'ip': LOGIN_ADDRESS,
    'location': SIGN_IN_LOCATION,
}
KNOWN_COUNTRIES = ['United Kingdom']


def _send_new_device_alert(user):
    return send_new_login_alert(user, NEW_DEVICE)


def _send_new_location_alert(user):
    return send_suspicious_location_alert(user, SIGN_IN_LOCATION, KNOWN_COUNTRIES)


@pytest.fixture()
def outbox(app, monkeypatch):
    """Every e-mail handed to the mail service, with mail switched on and the app reachable by name."""
    app.config['MAIL_ENABLED'] = True
    app.config['APP_URL'] = APP_ORIGIN
    sent = []

    def record(to, subject, content_html, **_options):
        sent.append({'to': to, 'subject': subject, 'html': content_html})
        return True

    monkeypatch.setattr(EmailService, 'send_email', staticmethod(record))
    return sent


@pytest.mark.parametrize(
    'send_alert',
    [_send_new_device_alert, _send_new_location_alert],
    ids=['new device', 'new location'],
)
def test_the_password_button_and_the_security_button_each_open_their_tab(app, user, outbox, send_alert):
    with app.test_request_context():
        assert send_alert(user) is True

    assert len(outbox) == 1
    links = LINK_PATTERN.findall(outbox[0]['html'])
    assert links == [PASSWORD_TAB_URL, SECURITY_TAB_URL]
