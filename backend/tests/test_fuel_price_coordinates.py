"""FIX-072: a zero latitude or longitude is a coordinate, at the server's lookup too."""
import pytest

from app.routes import external


@pytest.fixture
def lookups(monkeypatch):
    calls = []
    monkeypatch.setattr(external, 'reverse_geocode', lambda lat, lon, language: calls.append((lat, lon)) or {'country': 'FR', 'location': 'Somewhere'})
    monkeypatch.setattr('app.services.fuel_price_service.get_prices', lambda country, app, force=False: {
        'diesel': 1.5, 'currency': '€', 'currency_code': 'EUR', 'estimated': [], 'baseline': False, 'stale': False})
    return calls


@pytest.mark.parametrize(('query', 'expected'), [
    ('lat=51.48&lon=0', [(51.48, 0.0)]),
    ('lat=0&lon=23', [(0.0, 23.0)]),
    ('lat=0&lon=0', [(0.0, 0.0)]),
    ('lat=-1&lon=-1', [(-1.0, -1.0)]),
    ('lat=51.48', []),
    ('lat=91&lon=0', []),
    ('lat=nan&lon=0', []),
    ('lat=abc&lon=0', []),
])
def test_only_a_complete_pair_in_range_is_looked_up(client, user, auth_headers, lookups, query, expected):
    answer = client.get(f'/api/external/fuel-prices?country=UK&{query}', headers=auth_headers(user.id))

    assert answer.status_code == 200
    assert lookups == expected
