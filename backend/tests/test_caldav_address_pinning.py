"""Finding acf_a568fbed: a CalDAV connection goes to the address checked for its host, and only to that host.

Before, the address check resolved the calendar server's name and the CalDAV client resolved it again when it
connected, so a name could answer the check with a public address and the client with an internal one (DNS
rebinding), and the client followed redirects to any host. Against a real HTTPS server on this machine: a name
that changes its answer after the check still reaches the address checked, a redirect to another host is refused
while one on the same host is followed, and every address a name resolves to is checked.
"""
import http.server
import socket
import ssl
import threading

import pytest

from app import db
from app.models import User
from app.services import calendar_service
from app.services.calendar_service import CalendarService, connection_address, encrypt_password
from test_webdav_exchange_limits import self_signed_certificate

SERVER_NAME = 'caldav.example.com'
OTHER_SERVER_NAME = 'elsewhere.example.com'
LOOPBACK = '127.0.0.1'
PUBLIC_ADDRESS = '100.128.0.1'  # just past 100.64.0.0/10; documentation ranges do not count as public
PRIVATE_ADDRESS = '10.0.0.5'
METADATA_ADDRESS = '169.254.169.254'
UNAUTHORIZED = 401
TEMPORARY_REDIRECT = 307  # keeps the method; a 302 makes requests send GET
ANSWER_UNAUTHORIZED = 'unauthorized'
REDIRECT_ELSEWHERE = 'elsewhere'
REDIRECT_ON_THE_SAME_HOST = 'same host'
MOVED_PATH = '/moved/'


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *_arguments):
        pass

    def do_PROPFIND(self):
        self.server.hosts.append(self.headers.get('Host', ''))
        self.rfile.read(int(self.headers.get('Content-Length') or 0))
        location = self.server.redirect_for(self.path)
        if location:
            self.send_response(TEMPORARY_REDIRECT)
            self.send_header('Location', location)
        else:
            self.send_response(UNAUTHORIZED)
        self.send_header('Content-Length', '0')
        self.end_headers()


class CaldavServer(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, certificate_path, key_path):
        super().__init__((LOOPBACK, 0), Handler)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(certificate_path, key_path)
        self.socket = context.wrap_socket(self.socket, server_side=True)
        self.mode = ANSWER_UNAUTHORIZED
        self.hosts = []

    @property
    def port(self):
        return self.server_address[1]

    def redirect_for(self, path):
        if self.mode == REDIRECT_ELSEWHERE:
            return f'https://{OTHER_SERVER_NAME}:{self.port}/dav/'
        if self.mode == REDIRECT_ON_THE_SAME_HOST and path != MOVED_PATH:
            return MOVED_PATH
        return None


@pytest.fixture()
def caldav_server(tmp_path, monkeypatch):
    certificate_path, key_path = self_signed_certificate(tmp_path, SERVER_NAME)
    server = CaldavServer(certificate_path, key_path)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv('REQUESTS_CA_BUNDLE', str(certificate_path))
    for proxy in ('HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'):
        monkeypatch.delenv(proxy, raising=False)
    yield server
    server.shutdown()
    server.server_close()


@pytest.fixture()
def lookups(monkeypatch):
    """The calendar server's name answers the loopback server once, then an address nobody answers on."""
    real_lookup = socket.getaddrinfo
    asked = []

    def answer(host, port, *arguments, **keywords):
        if host not in (SERVER_NAME, OTHER_SERVER_NAME):
            return real_lookup(host, port, *arguments, **keywords)
        asked.append(host)
        first_answer = host == OTHER_SERVER_NAME or asked.count(SERVER_NAME) == 1
        address = LOOPBACK if first_answer else PUBLIC_ADDRESS
        return [(socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', (address, port))]

    monkeypatch.setattr(socket, 'getaddrinfo', answer)
    return asked


@pytest.fixture()
def second_account(user):
    other = User(username='second', email='second@example.com', is_active=True)
    other.set_password('Second-account-0123')
    db.session.add(other)
    db.session.commit()


def resolve_to(monkeypatch, *addresses):
    monkeypatch.setattr(socket, 'getaddrinfo', lambda host, port, *arguments, **keywords: [
        (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', (address, port)) for address in addresses])


def connect(user, server):
    source = {'id': 'fixture', 'provider': 'caldav', 'url': f'https://{SERVER_NAME}:{server.port}/dav/',
              'username': 'fixture', 'password': encrypt_password('fixture-password'), 'enabled': True}
    return CalendarService(user, source).connect()


def test_a_name_that_changes_its_answer_still_reaches_the_address_checked(user, caldav_server, lookups):
    connected, _ = connect(user, caldav_server)

    assert not connected  # the test server refuses every sign-in
    assert caldav_server.hosts and set(caldav_server.hosts) == {f'{SERVER_NAME}:{caldav_server.port}'}
    assert lookups == [SERVER_NAME]  # resolved once, for the check; the connection used that answer


def test_a_redirect_to_another_host_is_refused(user, caldav_server, lookups):
    caldav_server.mode = REDIRECT_ELSEWHERE

    connected, _ = connect(user, caldav_server)

    assert not connected
    assert caldav_server.hosts == [f'{SERVER_NAME}:{caldav_server.port}']
    assert OTHER_SERVER_NAME not in lookups


def test_a_redirect_on_the_same_host_is_followed(user, caldav_server, lookups):
    caldav_server.mode = REDIRECT_ON_THE_SAME_HOST

    connect(user, caldav_server)

    assert caldav_server.hosts[:2] == [f'{SERVER_NAME}:{caldav_server.port}'] * 2


def test_every_address_a_name_resolves_to_is_checked(app, second_account, monkeypatch):
    resolve_to(monkeypatch, PUBLIC_ADDRESS, PRIVATE_ADDRESS)

    assert connection_address(f'https://{SERVER_NAME}/dav/') == (None, calendar_service.LOCAL_NETWORK_DISABLED_MESSAGE)


def test_a_public_name_is_pinned_to_its_address(app, second_account, monkeypatch):
    resolve_to(monkeypatch, PUBLIC_ADDRESS)

    assert connection_address(f'https://{SERVER_NAME}/dav/') == (PUBLIC_ADDRESS, None)


def test_a_name_resolving_to_cloud_metadata_is_refused_even_for_a_single_account(app, user, monkeypatch):
    resolve_to(monkeypatch, METADATA_ADDRESS)

    assert connection_address(f'https://{SERVER_NAME}/dav/') == (None, calendar_service.ADDRESS_REFUSED_MESSAGE)


def test_an_unresolvable_name_is_not_contacted(app, user, monkeypatch):
    def unresolvable(*_arguments, **_keywords):
        raise socket.gaierror('name not known')
    monkeypatch.setattr(socket, 'getaddrinfo', unresolvable)

    assert connection_address(f'https://{SERVER_NAME}/dav/') == (None, calendar_service.UNRESOLVABLE_MESSAGE)
