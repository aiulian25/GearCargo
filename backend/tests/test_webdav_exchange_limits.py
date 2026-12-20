"""Finding acf_a0a551ad: a WebDAV server can no longer fill a worker's memory or hold workers with slow answers.

Against a real HTTPS server on this machine, with a certificate made for the test: a reply over its byte limit is
cut off however much the server would send; a reply that trickles is cut off at the exchange deadline, in the
headers as in the body; at most WEBDAV_EXCHANGES_AT_ONCE exchanges run for web requests at once; background work
takes no slot; and an ordinary PROPFIND still parses.
"""
import http.server
import ssl
import threading
import time
from datetime import datetime, timedelta, timezone

import pytest
import requests
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from app.routes import backup

SERVER_NAME = 'webdav.example.com'
LOOPBACK = '127.0.0.1'
PASSWORD = 'app-password'
LISTING = 'listing'
ENDLESS = 'endless'
DECLARED_HUGE = 'declared-huge'
TRICKLE = 'trickle'
SLOW_HEADERS = 'slow-headers'
USER_SEGMENT = 4  # /remote.php/dav/files/<user>/...
MULTI_STATUS = 207
ANSWERED = 200
BAD_REQUEST = 400
BUSY = 503
SMALL_REPLY_LIMIT = 256 * 1024
DECLARED_BYTES = 10 * SMALL_REPLY_LIMIT
FILLER = b'x' * (64 * 1024)
TRICKLE_PAUSE_SECONDS = 0.05
SERVER_GIVES_UP_SECONDS = 20
READ_TIMEOUT_SECONDS = 5  # each pause is far shorter, so this alone never ends a trickle
SHORT_DEADLINE_SECONDS = 1
CUT_OFF_MARGIN_SECONDS = 4
SIMULTANEOUS_REQUESTS = 4
CERTIFICATE_VALID = timedelta(days=1)
LISTING_XML = (
    '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">'
    '<d:response><d:href>/remote.php/dav/files/listing/</d:href><d:propstat><d:prop>'
    '<d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>'
    '<d:response><d:href>/remote.php/dav/files/listing/Backups/</d:href><d:propstat><d:prop>'
    '<d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>'
    '<d:response><d:href>/remote.php/dav/files/listing/gearcargo_backup.zip</d:href><d:propstat><d:prop>'
    '<d:resourcetype/><d:getcontentlength>2048</d:getcontentlength></d:prop></d:propstat></d:response>'
    '</d:multistatus>'
).encode()


def self_signed_certificate(folder, server_name=SERVER_NAME):
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, server_name)])
    now = datetime.now(timezone.utc)
    certificate = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
                   .serial_number(x509.random_serial_number())
                   .not_valid_before(now - CERTIFICATE_VALID).not_valid_after(now + CERTIFICATE_VALID)
                   .add_extension(x509.SubjectAlternativeName([x509.DNSName(server_name)]), critical=False)
                   .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
                   .sign(key, hashes.SHA256()))
    certificate_path, key_path = folder / 'server.pem', folder / 'server.key'
    certificate_path.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                           serialization.NoEncryption()))
    return certificate_path, key_path


def trickle(stream, piece):
    gives_up = time.monotonic() + SERVER_GIVES_UP_SECONDS
    while time.monotonic() < gives_up:
        stream.write(piece)
        stream.flush()
        time.sleep(TRICKLE_PAUSE_SECONDS)


def answer_listing(handler):
    handler.send_response(MULTI_STATUS)
    handler.send_header('Content-Type', 'application/xml')
    handler.send_header('Content-Length', str(len(LISTING_XML)))
    handler.end_headers()
    handler.wfile.write(LISTING_XML)


def answer_endlessly(handler):
    handler.send_response(MULTI_STATUS)
    handler.send_header('Connection', 'close')
    handler.end_headers()
    gives_up = time.monotonic() + SERVER_GIVES_UP_SECONDS
    while time.monotonic() < gives_up:
        handler.wfile.write(FILLER)


def answer_declaring_huge(handler):
    handler.send_response(MULTI_STATUS)
    handler.send_header('Content-Length', str(DECLARED_BYTES))
    handler.end_headers()
    trickle(handler.wfile, FILLER)


def answer_by_trickle(handler):
    handler.send_response(MULTI_STATUS)
    handler.send_header('Connection', 'close')
    handler.end_headers()
    trickle(handler.wfile, b'<')


def answer_headers_by_trickle(handler):
    handler.wfile.write(b'HTTP/1.1 207 Multi-Status\r\nX-Slow: ')
    trickle(handler.wfile, b'a')


BEHAVIOURS = {LISTING: answer_listing, ENDLESS: answer_endlessly, DECLARED_HUGE: answer_declaring_huge,
              TRICKLE: answer_by_trickle, SLOW_HEADERS: answer_headers_by_trickle}


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *_arguments):
        pass

    def do_PROPFIND(self):
        self.server.exchange_opened()
        try:
            BEHAVIOURS[self.path.split('/')[USER_SEGMENT]](self)
        except OSError:
            pass  # the client cut the exchange off
        finally:
            self.server.exchange_closed()
            self.close_connection = True


class WebdavServer(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, certificate_path, key_path):
        super().__init__((LOOPBACK, 0), Handler)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(certificate_path, key_path)
        self.socket = context.wrap_socket(self.socket, server_side=True)
        self.lock = threading.Lock()
        self.open_exchanges = 0
        self.most_open_exchanges = 0

    def exchange_opened(self):
        with self.lock:
            self.open_exchanges += 1
            self.most_open_exchanges = max(self.most_open_exchanges, self.open_exchanges)

    def exchange_closed(self):
        with self.lock:
            self.open_exchanges -= 1

    @property
    def url(self):
        return f'https://{SERVER_NAME}:{self.server_address[1]}'


@pytest.fixture()
def webdav_server(tmp_path, monkeypatch):
    certificate_path, key_path = self_signed_certificate(tmp_path)
    server = WebdavServer(certificate_path, key_path)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv('REQUESTS_CA_BUNDLE', str(certificate_path))
    for proxy in ('HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'):
        monkeypatch.delenv(proxy, raising=False)
    monkeypatch.setattr(backup, '_resolve_public_ips', lambda host, port=443: [LOOPBACK])
    yield server
    server.shutdown()
    server.server_close()


def propfind(server, behaviour, **limits):
    return backup._safe_webdav_request('PROPFIND', f'{backup._webdav_base_url(server.url)}/{behaviour}/',
                                       auth=(behaviour, PASSWORD), headers={'Depth': '1'},
                                       timeout=READ_TIMEOUT_SECONDS, **limits)


def post_destination(client, headers, endpoint, behaviour, server):
    return client.post(f'/api/backup/external/{endpoint}', headers=headers,
                       json={'url': server.url, 'api_key': f'{behaviour}:{PASSWORD}'})


@pytest.mark.parametrize('behaviour', [ENDLESS, DECLARED_HUGE])
def test_a_reply_over_its_limit_is_cut_off(webdav_server, behaviour):
    started = time.monotonic()

    with pytest.raises(backup.WebdavReplyTooLarge):
        propfind(webdav_server, behaviour, reply_limit=SMALL_REPLY_LIMIT)

    assert time.monotonic() - started < CUT_OFF_MARGIN_SECONDS


def test_browsing_a_server_that_sends_without_end_is_refused(webdav_server, client, user, auth_headers,
                                                              monkeypatch):
    monkeypatch.setattr(backup, 'WEBDAV_REPLY_MAX_BYTES', SMALL_REPLY_LIMIT)
    started = time.monotonic()

    answer = post_destination(client, auth_headers(user.id), 'browse', ENDLESS, webdav_server)

    assert answer.status_code == BAD_REQUEST, answer.get_json()
    assert time.monotonic() - started < CUT_OFF_MARGIN_SECONDS


@pytest.mark.parametrize('behaviour', [TRICKLE, SLOW_HEADERS])
def test_a_trickled_reply_is_cut_off_at_the_deadline(webdav_server, behaviour):
    started = time.monotonic()

    with pytest.raises(requests.exceptions.Timeout):
        propfind(webdav_server, behaviour, seconds=SHORT_DEADLINE_SECONDS)

    assert time.monotonic() - started < SHORT_DEADLINE_SECONDS + CUT_OFF_MARGIN_SECONDS


def test_slow_servers_never_take_more_than_their_slots(webdav_server, app, user, auth_headers, monkeypatch):
    monkeypatch.setattr(backup, 'WEBDAV_EXCHANGE_SECONDS', SHORT_DEADLINE_SECONDS)
    headers = auth_headers(user.id)
    statuses = []
    ready = threading.Barrier(SIMULTANEOUS_REQUESTS)

    def test_the_trickling_server():
        ready.wait()
        statuses.append(post_destination(app.test_client(), headers, 'test', TRICKLE, webdav_server).status_code)

    requests_at_once = [threading.Thread(target=test_the_trickling_server) for _ in range(SIMULTANEOUS_REQUESTS)]
    started = time.monotonic()
    for each in requests_at_once:
        each.start()
    for each in requests_at_once:
        each.join(SHORT_DEADLINE_SECONDS + CUT_OFF_MARGIN_SECONDS)

    assert webdav_server.most_open_exchanges <= backup.WEBDAV_EXCHANGES_AT_ONCE
    assert statuses.count(BUSY) == SIMULTANEOUS_REQUESTS - backup.WEBDAV_EXCHANGES_AT_ONCE, statuses
    assert time.monotonic() - started < SHORT_DEADLINE_SECONDS + CUT_OFF_MARGIN_SECONDS


def test_background_work_takes_no_slot(webdav_server, app, monkeypatch):
    monkeypatch.setattr(backup, 'WEBDAV_EXCHANGES_AT_ONCE', 0)  # as if web requests held every slot

    assert propfind(webdav_server, LISTING).status_code == MULTI_STATUS
    with app.test_request_context(), pytest.raises(backup.WebdavBusy):
        propfind(webdav_server, LISTING)


def test_an_ordinary_propfind_still_parses(webdav_server, client, user, auth_headers):
    headers = auth_headers(user.id)

    connection = post_destination(client, headers, 'test', LISTING, webdav_server)
    folders = post_destination(client, headers, 'browse', LISTING, webdav_server)
    files = post_destination(client, headers, 'files', LISTING, webdav_server)

    assert connection.status_code == ANSWERED and connection.get_json()['success'] is True, connection.get_json()
    assert folders.status_code == ANSWERED and folders.get_json()['folders'] == ['Backups'], folders.get_json()
    assert files.status_code == ANSWERED, files.get_json()
    assert [(item['name'], item['size']) for item in files.get_json()['files']] == [('gearcargo_backup.zip', 2048)]
