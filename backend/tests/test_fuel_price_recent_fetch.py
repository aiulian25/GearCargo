"""FIX-285: repeated reads of a cold or unavailable price cache ask the provider once per short window."""
import pytest

from app.services import fuel_price_service as prices

UK_QUOTE = {'diesel': 1.67, 'petrol': 1.55, 'currency': '£', 'last_update': '2026-12-28', prices.ESTIMATED_KEY: []}


@pytest.fixture()
def provider(monkeypatch):
    calls = []
    state = {'answer': UK_QUOTE}

    def fetch(country):
        calls.append(country)
        if state['answer'] is None:
            raise RuntimeError('provider down')
        return dict(state['answer'])

    monkeypatch.setattr(prices, '_redis_get', lambda country, app: None)
    monkeypatch.setattr(prices, '_redis_set', lambda country, data, app: None)
    monkeypatch.setattr(prices, 'record_price_history', lambda country, data, app: None)
    monkeypatch.setattr(prices, '_fetch_uk_prices', lambda app: fetch('UK'))
    monkeypatch.setattr(prices, '_fetch_eu_prices_for_country', lambda country, app: fetch(country))
    return calls, state


def test_three_reads_of_a_cold_cache_ask_the_provider_once(app, provider):
    calls, _ = provider
    answers = [prices.get_prices('UK', app)['diesel'] for _ in range(3)]
    assert answers == [1.67, 1.67, 1.67] and calls == ['UK']


def test_an_outage_is_asked_once_and_the_baseline_answers_meanwhile(app, provider):
    calls, state = provider
    state['answer'] = None
    answers = [prices.get_prices('UK', app) for _ in range(3)]
    assert calls == ['UK'] and all(answer.get('baseline') for answer in answers)


def test_after_the_window_the_provider_is_asked_again_and_recovery_is_used(app, provider, monkeypatch):
    calls, state = provider
    state['answer'] = None
    prices.get_prices('UK', app)
    monkeypatch.setattr(prices, 'RECENT_FETCH_SECONDS', 0)
    state['answer'] = UK_QUOTE
    assert prices.get_prices('UK', app)['diesel'] == 1.67
    assert calls == ['UK', 'UK']


def test_each_country_has_its_own_window_and_a_forced_refresh_still_asks(app, provider):
    calls, _ = provider
    prices.get_prices('UK', app)
    prices.get_prices('GB', app)
    prices.get_prices('DE', app)
    prices.get_prices('UK', app, force=True)
    assert calls == ['UK', 'DE', 'UK']
