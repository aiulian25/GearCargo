"""CalDAV servers on the local network: only on a single-account instance or when allowed (audit L-8).

Before, any account could save or test a loopback or LAN calendar URL, and the three answers of a
connection test (authentication failed / not found / unavailable) let it look around the operator's
network. CALDAV_ALLOW_LOCAL_NETWORK: empty or 'auto' allows them while the instance has one account,
'true' always, anything else never.
"""
import socket

import caldav
import pytest

from app import db
from app.models import User
from app.services import calendar_service
from app.services.calendar_service import CalendarService, encrypt_password, validate_calendar_source

LOCAL_NETWORK_DISABLED = 'calendar.source.local_network_disabled'
SETTING = 'CALDAV_ALLOW_LOCAL_NETWORK'
LAN_URL = 'http://192.168.1.20:5232/caldav/'
PUBLIC_URL = 'https://caldav.example.net/dav/'
PUBLIC_ADDRESS = '100.128.0.1'  # just past 100.64.0.0/10; documentation ranges do not count as public
PRIVATE_ADDRESS = '10.0.0.5'
LOCAL_URLS = [
    LAN_URL,
    'http://localhost:5232/',
    'http://nas.local/dav/',
    'https://127.0.0.1/dav/',
    'https://[::1]/dav/',
    'https://100.64.0.7/dav/',  # shared address space: not public, not "private" either
]


def source(url):
    return {'id': 'fixture', 'provider': 'caldav', 'url': url, 'username': 'fixture'}


@pytest.fixture()
def second_account(user):
    other = User(username='second', email='second@example.com', is_active=True)
    other.set_password('Second-account-0123')
    db.session.add(other)
    db.session.commit()


@pytest.fixture()
def resolve_to(monkeypatch):
    def answer(address):
        monkeypatch.setattr(socket, 'getaddrinfo',
                            lambda host, port, **_: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', (address, port))])
    return answer


@pytest.fixture()
def no_connection(monkeypatch):
    def refuse(*args, **kwargs):
        raise AssertionError('A refused calendar server was contacted')
    monkeypatch.setattr(caldav, 'DAVClient', refuse)


def test_a_single_account_may_use_a_calendar_server_on_the_local_network(user):
    assert validate_calendar_source(source(LAN_URL)) is None


@pytest.mark.parametrize('url', LOCAL_URLS)
def test_with_several_accounts_local_servers_are_refused(second_account, url):
    assert validate_calendar_source(source(url)) == LOCAL_NETWORK_DISABLED


def test_a_name_that_resolves_to_a_private_address_is_refused(second_account, resolve_to):
    resolve_to(PRIVATE_ADDRESS)
    assert validate_calendar_source(source(PUBLIC_URL)) == LOCAL_NETWORK_DISABLED


def test_public_servers_stay_allowed_with_several_accounts(second_account, resolve_to):
    resolve_to(PUBLIC_ADDRESS)
    assert validate_calendar_source(source(PUBLIC_URL)) is None


def test_an_unresolvable_name_is_not_taken_for_a_local_one(second_account, monkeypatch):
    def unresolvable(*args, **kwargs):
        raise socket.gaierror('name not known')
    monkeypatch.setattr(socket, 'getaddrinfo', unresolvable)
    assert validate_calendar_source(source(PUBLIC_URL)) is None


def test_the_administrator_can_allow_them_with_several_accounts(app, second_account, monkeypatch):
    monkeypatch.setitem(app.config, SETTING, 'true')
    assert validate_calendar_source(source(LAN_URL)) is None


def test_the_administrator_can_refuse_them_for_a_single_account(app, user, monkeypatch):
    monkeypatch.setitem(app.config, SETTING, 'false')
    assert validate_calendar_source(source(LAN_URL)) == LOCAL_NETWORK_DISABLED


def test_the_connection_test_refuses_without_contacting_the_server(client, user, second_account, auth_headers,
                                                                    no_connection):
    response = client.post('/api/calendar/test', headers=auth_headers(user.id),
                           json={'source': {**source(LAN_URL), 'password': 'fixture-password'}})

    assert response.status_code == 400
    assert response.get_json()['message_key'] == LOCAL_NETWORK_DISABLED


def test_a_saved_local_source_is_not_contacted_once_refused(user, second_account, no_connection):
    saved = {**source(LAN_URL), 'password': encrypt_password('fixture-password'), 'enabled': True}

    connected, message = CalendarService(user, saved).connect()

    assert not connected and message == calendar_service.LOCAL_NETWORK_DISABLED_MESSAGE
