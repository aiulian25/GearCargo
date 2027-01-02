"""FIX-200: the weekly refresh counts every expected country it could not refresh."""
import pytest

from app.services import fuel_price_service as prices

EU_EXPECTED = len(prices.EU_COUNTRY_NAMES)
QUOTE = {'diesel': 1.5, 'petrol': 1.6, 'currency': '€', prices.ESTIMATED_KEY: []}


@pytest.fixture()
def providers(monkeypatch):
    stored = {}
    answers = {'uk': dict(QUOTE), 'eu': {}}

    def answer(name):
        value = answers[name]
        if isinstance(value, Exception):
            raise value
        return value

    monkeypatch.setattr(prices, '_fetch_uk_prices', lambda app: answer('uk'))
    monkeypatch.setattr(prices, '_fetch_eu_bulletin_all', lambda app: answer('eu'))
    monkeypatch.setattr(prices, '_redis_set', lambda country, data, app: stored.__setitem__(country, data))
    monkeypatch.setattr(prices, 'record_price_history', lambda country, data, app: None)

    class NoWait:
        def read(self):
            return None

        def wait_for_refresh(self, timeout):
            return None
    monkeypatch.setattr('app.services.exchange_rates.rate_cache', lambda app: NoWait())
    return answers, stored


@pytest.mark.parametrize('uk, eu, expected', [
    ({}, {}, (0, 1 + EU_EXPECTED)),
    (None, {}, (0, 1 + EU_EXPECTED)),
    (dict(QUOTE), {'FR': dict(QUOTE)}, (2, EU_EXPECTED - 1)),
    (RuntimeError('down'), RuntimeError('down'), (0, 1 + EU_EXPECTED)),
    (dict(QUOTE), {code: dict(QUOTE) for code in prices.EU_COUNTRY_NAMES}, (1 + EU_EXPECTED, 0)),
])
def test_the_refresh_counts_each_expected_country(app, providers, uk, eu, expected):
    answers, stored = providers
    answers['uk'], answers['eu'] = uk, eu
    assert prices.refresh_all_prices(app) == expected
    if expected[0]:
        assert ('UK' in stored) == ('GB' in stored)
