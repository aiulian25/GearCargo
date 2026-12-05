"""GC-104, audit M-1: forwarded headers are believed only from a proxy the operator named.

A peer's address range proves nothing: a LAN client, Docker's gateway or a client behind Docker Desktop or
rootless Docker arrive from private addresses too, and under the former "auto" each of them chose its own
address with X-Forwarded-For.

Public peers here are real global addresses: ipaddress counts the TEST-NET documentation ranges and the
198.18.0.0/15 benchmarking range as non-public.
"""
import pytest
from flask import Flask, request
from werkzeug.test import Client
from werkzeug.wrappers import Response

from app.routes.auth import get_real_client_ip
from app.services.proxy_trust import (
    IGNORED_FORWARDED_FOR_WARNING,
    RETIRED_AUTOMATIC_TRUST,
    RETIRED_AUTOMATIC_TRUST_WARNING,
    UNPROXIED_PUBLIC_PEER_WARNING,
    UNREADABLE_FORWARDED_FOR_WARNING,
    ProxyTrust,
    ProxyTrustMiddleware,
    install_proxy_trust,
    parse_trusted_proxies,
    parse_trusted_proxy_count,
)

SPOOFED = '1.1.1.1'
CLIENT = '9.9.9.9'           # appended by the proxy: the rightmost entry
FORWARDED_FOR = f'{SPOOFED}, {CLIENT}'
PUBLIC_PEER = '8.8.8.8'
DOCKER_PROXY = '172.18.0.2'
DOCKER_NETWORK = '172.18.0.0/16'
DOCKER_GATEWAY = '172.17.0.1'
LAN_CLIENT = '192.168.1.20'
LOOPBACK = '127.0.0.1'
NOT_GIVEN = ''
PRIVATE_PEERS = (LOOPBACK, '::1', '10.0.0.5', DOCKER_PROXY, DOCKER_GATEWAY, LAN_CLIENT, 'fd00::5',
                 '100.100.1.1')  # the last one: a Tailscale/CGNAT address
UNREADABLE_ENTRIES = ('not-an-address', '<script>', '1.2.3.4:5678', 'unknown')


def request_through_app(count, peer, path='/client-ip', headers=None, proxies=NOT_GIVEN):
    app = Flask(__name__)
    app.config['TRUSTED_PROXY_COUNT'] = count
    app.config['TRUSTED_PROXIES'] = proxies
    app.add_url_rule('/client-ip', view_func=get_real_client_ip)
    app.add_url_rule('/url-root', endpoint='url_root', view_func=lambda: request.url_root)
    install_proxy_trust(app)
    response = app.test_client().get(path, headers=headers or {}, environ_base={'REMOTE_ADDR': peer})
    return response.get_data(as_text=True)


class RecordingLogger:
    def __init__(self):
        self.warnings = []

    def warning(self, message, *arguments):
        self.warnings.append(message)


def empty_wsgi_app(environ, start_response):
    return Response()(environ, start_response)


def warnings_for(count, connections, proxies=NOT_GIVEN):
    logger = RecordingLogger()
    client = Client(ProxyTrustMiddleware(empty_wsgi_app, ProxyTrust.from_settings(count, proxies), logger))
    for peer, forwarded_for in connections:
        headers = {'X-Forwarded-For': forwarded_for} if forwarded_for else {}
        client.get('/', headers=headers, environ_base={'REMOTE_ADDR': peer})
    return logger.warnings


@pytest.mark.parametrize('count', [NOT_GIVEN, RETIRED_AUTOMATIC_TRUST, '0'])
@pytest.mark.parametrize('peer', PRIVATE_PEERS)
def test_a_private_peer_cannot_choose_its_address_unless_named_as_a_proxy(count, peer):
    headers = {'X-Forwarded-For': FORWARDED_FOR}
    assert request_through_app(count, peer, headers=headers) == peer


@pytest.mark.parametrize('proxies, peer', [
    (DOCKER_PROXY, DOCKER_PROXY),
    (DOCKER_NETWORK, DOCKER_PROXY),
    (f'10.0.0.5, {DOCKER_NETWORK}', DOCKER_PROXY),
    (DOCKER_NETWORK, f'::ffff:{DOCKER_PROXY}'),  # a dual-stack listener
    ('fd00::/8', 'fd00::5'),
    ('100.64.0.0/10', '100.100.1.1'),  # a proxy on Tailscale
])
def test_a_listed_proxy_sets_the_client_address(proxies, peer):
    headers = {'X-Forwarded-For': FORWARDED_FOR}
    assert request_through_app(NOT_GIVEN, peer, headers=headers, proxies=proxies) == CLIENT


@pytest.mark.parametrize('peer', [LAN_CLIENT, DOCKER_GATEWAY, LOOPBACK, PUBLIC_PEER, '2001:4860:4860::8888'])
def test_a_peer_outside_the_list_is_not_trusted(peer):
    headers = {'X-Forwarded-For': FORWARDED_FOR}
    assert request_through_app(NOT_GIVEN, peer, headers=headers, proxies=DOCKER_NETWORK) == peer


@pytest.mark.parametrize('peer', [None, '', '/run/gunicorn.sock'])
def test_an_empty_or_unreadable_peer_is_never_a_listed_proxy(peer):
    assert not ProxyTrust.from_settings(NOT_GIVEN, '0.0.0.0/0, ::/0').trusts(peer)


def test_only_a_trusted_proxy_sets_scheme_host_and_prefix():
    headers = {'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'cars.example', 'X-Forwarded-Prefix': '/cars'}
    assert request_through_app(NOT_GIVEN, DOCKER_PROXY, '/url-root', headers) == 'http://localhost/'
    assert request_through_app(NOT_GIVEN, LAN_CLIENT, '/url-root', headers, DOCKER_NETWORK) == 'http://localhost/'
    assert request_through_app(NOT_GIVEN, DOCKER_PROXY, '/url-root', headers, DOCKER_NETWORK) == 'https://cars.example/cars/'


@pytest.mark.parametrize('count, forwarded_for', [('1', FORWARDED_FOR), ('2', f'{FORWARDED_FOR}, 10.0.0.7')])
def test_an_explicit_count_keeps_its_meaning_for_every_peer(count, forwarded_for):
    headers = {'X-Forwarded-For': forwarded_for}
    assert request_through_app(count, PUBLIC_PEER, headers=headers) == CLIENT


@pytest.mark.parametrize('count', [NOT_GIVEN, '0', '1'])
def test_listed_proxies_take_one_hop_unless_a_chain_is_counted(count):
    headers = {'X-Forwarded-For': FORWARDED_FOR}
    assert request_through_app(count, DOCKER_PROXY, headers=headers, proxies=DOCKER_NETWORK) == CLIENT


def test_a_counted_chain_behind_a_listed_proxy():
    headers = {'X-Forwarded-For': f'{FORWARDED_FOR}, 10.0.0.7'}  # the CDN edge, appended by the listed proxy
    assert request_through_app('2', DOCKER_PROXY, headers=headers, proxies=DOCKER_NETWORK) == CLIENT


@pytest.mark.parametrize('entry', UNREADABLE_ENTRIES)
@pytest.mark.parametrize('count, proxies', [(NOT_GIVEN, DOCKER_NETWORK), ('1', NOT_GIVEN)])
def test_an_entry_that_is_not_an_ip_address_never_becomes_the_client(entry, count, proxies):
    headers = {'X-Forwarded-For': f'{SPOOFED}, {entry}'}
    assert request_through_app(count, DOCKER_PROXY, headers=headers, proxies=proxies) == DOCKER_PROXY


def test_an_unreadable_entry_warns_once():
    connections = [(DOCKER_PROXY, 'not-an-address')] * 2
    assert warnings_for(NOT_GIVEN, connections, DOCKER_NETWORK) == [UNREADABLE_FORWARDED_FOR_WARNING]


def test_an_ignored_forwarded_for_warns_once():
    assert warnings_for('0', [(DOCKER_PROXY, FORWARDED_FOR)] * 2) == [IGNORED_FORWARDED_FOR_WARNING]
    assert warnings_for(NOT_GIVEN, [(LAN_CLIENT, FORWARDED_FOR)] * 2, DOCKER_NETWORK) == [IGNORED_FORWARDED_FOR_WARNING]


def test_a_trusted_count_reached_directly_from_a_public_peer_warns_once():
    assert warnings_for('1', [(PUBLIC_PEER, None)] * 2) == [UNPROXIED_PUBLIC_PEER_WARNING]


@pytest.mark.parametrize('count, proxies, peer, forwarded_for', [
    (NOT_GIVEN, NOT_GIVEN, PUBLIC_PEER, None),
    ('0', NOT_GIVEN, PUBLIC_PEER, None),
    (NOT_GIVEN, DOCKER_NETWORK, DOCKER_PROXY, FORWARDED_FOR),
    (NOT_GIVEN, DOCKER_NETWORK, PUBLIC_PEER, None),  # a listed proxy never lets a direct client choose
    ('1', NOT_GIVEN, DOCKER_PROXY, FORWARDED_FOR),
    ('1', NOT_GIVEN, PUBLIC_PEER, FORWARDED_FOR),  # a CDN
    ('1', NOT_GIVEN, LOOPBACK, None),  # a request from inside the container
])
def test_a_consistent_topology_logs_nothing(count, proxies, peer, forwarded_for):
    assert warnings_for(count, [(peer, forwarded_for)], proxies) == []


@pytest.mark.parametrize('configured, expected', [
    (RETIRED_AUTOMATIC_TRUST, None),
    (' AUTO ', None),
    (NOT_GIVEN, None),  # a blank TRUSTED_PROXY_COUNT= in .env
    (None, None),
    ('0', 0),
    ('2', 2),
    (1, 1),
])
def test_the_count_is_a_whole_number_or_not_given(configured, expected):
    assert parse_trusted_proxy_count(configured) == expected


@pytest.mark.parametrize('configured, expected', [
    (NOT_GIVEN, ()),
    (None, ()),
    (' 10.0.0.5 ,, 172.18.0.0/16 ', ('10.0.0.5/32', '172.18.0.0/16')),
    ('172.18.0.9/16', ('172.18.0.0/16',)),  # host bits are dropped, the network stays
    ('fd00::/8', ('fd00::/8',)),
])
def test_the_proxy_list_holds_addresses_and_networks(configured, expected):
    assert tuple(str(network) for network in parse_trusted_proxies(configured)) == expected


@pytest.mark.parametrize('count, proxies, setting', [
    ('-1', NOT_GIVEN, 'TRUSTED_PROXY_COUNT'),
    ('one', NOT_GIVEN, 'TRUSTED_PROXY_COUNT'),
    ('1.5', NOT_GIVEN, 'TRUSTED_PROXY_COUNT'),
    ('true', NOT_GIVEN, 'TRUSTED_PROXY_COUNT'),
    (NOT_GIVEN, 'cloudflared', 'TRUSTED_PROXIES'),
    (NOT_GIVEN, '10.0.0.0/33', 'TRUSTED_PROXIES'),
    (NOT_GIVEN, '10.0.0.5; 10.0.0.6', 'TRUSTED_PROXIES'),
])
def test_an_unreadable_setting_stops_startup(count, proxies, setting):
    app = Flask(__name__)
    app.config['TRUSTED_PROXY_COUNT'] = count
    app.config['TRUSTED_PROXIES'] = proxies
    with pytest.raises(ValueError, match=setting):
        install_proxy_trust(app)


def test_the_retired_auto_trusts_nobody_and_says_so_at_startup(caplog):
    app = Flask(__name__)
    app.config['TRUSTED_PROXY_COUNT'] = RETIRED_AUTOMATIC_TRUST
    install_proxy_trust(app)

    assert RETIRED_AUTOMATIC_TRUST_WARNING in [record.msg for record in caplog.records]


def test_the_retired_auto_is_harmless_next_to_a_proxy_list(caplog):
    headers = {'X-Forwarded-For': FORWARDED_FOR}

    assert request_through_app(RETIRED_AUTOMATIC_TRUST, DOCKER_PROXY, headers=headers, proxies=DOCKER_NETWORK) == CLIENT
    assert RETIRED_AUTOMATIC_TRUST_WARNING not in [record.msg for record in caplog.records]


def test_health_probes_are_answered_before_proxy_trust(app, caplog):
    spoofed = {'headers': {'X-Forwarded-For': SPOOFED}, 'environ_base': {'REMOTE_ADDR': PUBLIC_PEER}}
    client = app.test_client()

    client.get('/health/live', **spoofed)
    assert IGNORED_FORWARDED_FOR_WARNING not in [record.msg for record in caplog.records]

    # Positive control: the same request to any other path is checked.
    client.get('/api/app-version', **spoofed)
    assert IGNORED_FORWARDED_FOR_WARNING in [record.msg for record in caplog.records]
