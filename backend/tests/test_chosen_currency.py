"""A money record carries the currency its owner chose, never a built-in one.

Until late July 2026 every expense was saved as EUR and every policy as USD, whatever the
person paid in. These tests pin the owner's currency on every creation path, and the review
that lets a person correct the old labels without converting any amount.
"""
from datetime import date, datetime
from decimal import Decimal

import pytest
from sqlalchemy import null

from app import db
from app.models import Entry, FuelEntry, ParkingEntry, TaxEntry, User, Vehicle
from app.models.insurance import InsurancePolicy
from app.models.reconciliation import StatementBatch, StatementMatch, StatementTransaction
from app.models.user import DEFAULT_CURRENCY
from app.services.csv_io import import_entries_csv
from app.services.currency_review import KEPT_CURRENCIES_PREFERENCE
from app.services.lubelog_import import import_lubelog_to_gearcargo
from tests.test_lubelog_import import VEHICLE_ONE, _lubelog_zip

REVIEW_URL = '/api/vehicles/currency-review'
ENTRY_DATE = '2026-03-01'


@pytest.fixture(autouse=True)
def application_context(app):
    with app.app_context():
        yield


def _vehicle(user_id):
    vehicle = Vehicle(user_id=user_id, name='Qashqai', make='Nissan', model='Qashqai',
                      current_mileage=50000, distance_unit='km')
    db.session.add(vehicle)
    db.session.commit()
    return vehicle


def _account(currency, email='ron@example.com'):
    account = User(username=email.split('@')[0], email=email, is_active=True, currency=currency)
    account.set_password('StrongPass123!')
    db.session.add(account)
    db.session.commit()
    return account


@pytest.mark.parametrize('chosen, expected', [('RON', 'RON'), (None, DEFAULT_CURRENCY)])
def test_a_record_saved_without_a_currency_takes_its_owners_currency(app, chosen, expected):
    account = _account(chosen)
    vehicle = _vehicle(account.id)
    db.session.add_all([
        FuelEntry(user_id=account.id, vehicle_id=vehicle.id, date=date(2026, 3, 1), amount=70),
        InsurancePolicy(user_id=account.id, vehicle_id=vehicle.id, provider='Acme', premium=720,
                        start_date=date(2026, 1, 1), end_date=date(2026, 12, 31)),
    ])
    db.session.commit()

    assert FuelEntry.query.one().currency == expected
    assert InsurancePolicy.query.one().currency == expected


def test_a_currency_stored_as_unknown_stays_unknown(app, user):
    """Legacy imports force "unknown" with null(); the default must not guess for them."""
    vehicle = _vehicle(user.id)
    db.session.add(FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=date(2026, 3, 1),
                             amount=70, currency=null()))
    db.session.commit()

    assert FuelEntry.query.one().currency is None


CREATE_ROUTES = [
    ('/api/fuel', {'liters': 40, 'price_per_liter': 1.5, 'odometer': 51000}),
    ('/api/services', {'service_types': ['oil_change'], 'mileage': 51000, 'total_cost': 80}),
    ('/api/repairs', {'repair_types': ['brakes'], 'mileage': 51000, 'total_cost': 200}),
    ('/api/taxes', {'tax_type': 'road_tax', 'amount': 180, 'status': 'paid'}),
    ('/api/parking', {'parking_type': 'street', 'amount': 5, 'location': 'High St'}),
    ('/api/consumables', {'consumable_type': 'tire', 'amount': 420.5, 'brand': 'Michelin'}),
    ('/api/insurance', {'provider': 'Acme', 'start_date': '2026-01-01', 'end_date': '2026-12-31',
                        'premium': 720}),
]


@pytest.mark.parametrize('url, fields', CREATE_ROUTES, ids=[url for url, _ in CREATE_ROUTES])
def test_every_create_route_defaults_to_the_account_currency(app, client, auth_headers, url, fields):
    account = _account('RON')
    payload = {'vehicle_id': _vehicle(account.id).id, 'date': ENTRY_DATE, **fields}

    response = client.post(url, json=payload, headers=auth_headers(account.id))

    assert response.status_code == 201, response.json
    record = response.json.get('entry') or response.json.get('policy')
    assert record['currency'] == 'RON'


def test_a_currency_given_with_the_record_wins_over_the_account_currency(app, client, auth_headers):
    account = _account('RON')
    payload = {'vehicle_id': _vehicle(account.id).id, 'date': ENTRY_DATE, 'currency': 'EUR',
               'liters': 40, 'price_per_liter': 1.5, 'odometer': 51000}

    response = client.post('/api/fuel', json=payload, headers=auth_headers(account.id))

    assert response.json['entry']['currency'] == 'EUR'


def test_a_lubelogger_import_is_labelled_with_the_importing_accounts_currency(app):
    account = _account('RON', 'lubelog-ron@example.com')
    fill = {'_id': 20, 'VehicleId': 1, 'Gallons': 40.0, 'IsFillToFull': True, 'Cost': 70.0,
            'Mileage': 1000, 'Date': datetime(2026, 3, 1)}

    result = import_lubelog_to_gearcargo(account, _lubelog_zip([VEHICLE_ONE, fill]),
                                         merge_mode='merge', distance_unit='km',
                                         source_volume_unit='liters', source_distance_unit='km')

    assert result.get('error') is None, result
    assert [entry.currency for entry in FuelEntry.query.all()] == ['RON']


def test_a_csv_import_without_a_currency_column_uses_the_account_currency(app):
    account = _account('RON', 'csv-ron@example.com')
    vehicle = _vehicle(account.id)

    summary = import_entries_csv(account, 'fuel', f'vehicle_id,date,amount\n{vehicle.id},{ENTRY_DATE},70\n')

    assert summary['created'] == 1, summary
    assert FuelEntry.query.one().currency == 'RON'


@pytest.fixture()
def legacy_garage(app, user):
    """A GBP account whose older records still carry the built-in EUR and USD labels."""
    vehicle = _vehicle(user.id)
    db.session.add_all([
        FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=date(2026, 1, 10), amount=70, currency='EUR'),
        TaxEntry(user_id=user.id, vehicle_id=vehicle.id, date=date(2026, 7, 26), amount=180, currency='EUR'),
        FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=date(2026, 8, 8), amount=71.06, currency='GBP'),
        InsurancePolicy(user_id=user.id, vehicle_id=vehicle.id, provider='Acme', premium=720, currency='USD',
                        start_date=date(2026, 2, 1), end_date=date(2027, 1, 31)),
    ])
    db.session.commit()
    return user, vehicle


def _review(client, headers):
    return client.get(REVIEW_URL, headers=headers).json


def _shown(review):
    """A review as the person sees it: without the token that ties a decision to it."""
    return {**review, 'groups': [{key: value for key, value in group.items() if key != 'review_token'}
                                 for group in review['groups']]}


def _token(client, headers, currency):
    return next(group['review_token'] for group in _review(client, headers)['groups'] if group['currency'] == currency)


def _relabel(client, headers, currency, review_token=None):
    """Confirm the group as it is shown right now, or under an earlier review's token."""
    return client.post(REVIEW_URL, headers=headers, json={
        'currency': currency, 'action': 'relabel', 'review_token': review_token or _token(client, headers, currency)})


def test_the_review_lists_records_still_carrying_a_built_in_label(client, auth_headers, legacy_garage):
    user, _vehicle_row = legacy_garage

    assert _shown(_review(client, auth_headers(user.id))) == {'account_currency': 'GBP', 'groups': [
        {'currency': 'EUR', 'count': 2, 'first_date': '2026-01-10', 'last_date': '2026-07-26'},
        {'currency': 'USD', 'count': 1, 'first_date': '2026-02-01', 'last_date': '2026-02-01'},
    ]}


def test_records_in_the_accounts_own_currency_are_never_reviewed(client, auth_headers, legacy_garage):
    user, _vehicle_row = legacy_garage
    user.currency = 'EUR'
    db.session.commit()

    assert [group['currency'] for group in _review(client, auth_headers(user.id))['groups']] == ['USD']


def test_relabelling_changes_the_label_and_never_the_amount(client, auth_headers, legacy_garage):
    user, _vehicle_row = legacy_garage
    headers = auth_headers(user.id)
    revisions_before = {entry.id: entry.revision for entry in FuelEntry.query.all()}

    response = _relabel(client, headers, 'EUR')

    assert response.status_code == 200, response.json
    assert response.json['relabelled'] == 2
    assert [group['currency'] for group in response.json['groups']] == ['USD']
    assert sorted((entry.currency, entry.amount) for entry in FuelEntry.query.all()) == [
        ('GBP', Decimal('70.00')), ('GBP', Decimal('71.06'))]
    assert TaxEntry.query.one().amount == Decimal('180.00')
    assert TaxEntry.query.one().currency == 'GBP'
    relabelled, untouched = FuelEntry.query.order_by(FuelEntry.date).all()
    assert relabelled.revision == revisions_before[relabelled.id] + 1
    assert untouched.revision == revisions_before[untouched.id]
    assert InsurancePolicy.query.one().currency == 'USD'


def test_relabelling_a_policy_group_corrects_its_built_in_label(client, auth_headers, legacy_garage):
    user, _vehicle_row = legacy_garage

    response = _relabel(client, auth_headers(user.id), 'USD')

    assert response.json['relabelled'] == 1
    policy = InsurancePolicy.query.one()
    assert (policy.currency, policy.premium) == ('GBP', Decimal('720.00'))


def test_keeping_a_group_leaves_its_records_alone_and_is_not_asked_again(client, auth_headers, legacy_garage):
    user, _vehicle_row = legacy_garage
    headers = auth_headers(user.id)

    response = client.post(REVIEW_URL, json={'currency': 'EUR', 'action': 'keep'}, headers=headers)

    assert response.status_code == 200, response.json
    assert response.json['relabelled'] == 0
    assert [group['currency'] for group in _review(client, headers)['groups']] == ['USD']
    assert TaxEntry.query.one().currency == 'EUR'
    assert db.session.get(User, user.id).preferences[KEPT_CURRENCIES_PREFERENCE] == ['EUR']


def test_an_expense_matched_to_a_statement_keeps_its_recorded_currency(client, auth_headers, legacy_garage):
    """A match is only possible in the statement's own currency, so that label was confirmed."""
    user, _vehicle_row = legacy_garage
    matched = TaxEntry.query.one()
    batch = StatementBatch(user_id=user.id, name='Card', source_key='s' * 64, selection_hash='h' * 64)
    db.session.add(batch)
    db.session.flush()
    transaction = StatementTransaction(batch_id=batch.id, user_id=user.id, row_number=1, fingerprint='t' * 64,
                                       date=matched.date, amount=180, currency='EUR', vendor='DVLA')
    db.session.add(transaction)
    db.session.flush()
    db.session.add(StatementMatch(user_id=user.id, transaction_id=transaction.id, entry_id=matched.id,
                                  amount=180, entry_signature='e' * 64))
    db.session.commit()
    headers = auth_headers(user.id)

    assert _shown(_review(client, headers))['groups'][0] == {
        'currency': 'EUR', 'count': 1, 'first_date': '2026-01-10', 'last_date': '2026-01-10'}
    _relabel(client, headers, 'EUR')

    assert TaxEntry.query.one().currency == 'EUR'


def test_another_accounts_records_are_never_relabelled(client, auth_headers, legacy_garage):
    user, _vehicle_row = legacy_garage
    neighbour = _account('GBP', 'neighbour@example.com')
    neighbour_vehicle = _vehicle(neighbour.id)
    db.session.add(ParkingEntry(user_id=neighbour.id, vehicle_id=neighbour_vehicle.id, date=date(2026, 2, 2),
                                amount=5, currency='EUR'))
    db.session.commit()

    _relabel(client, auth_headers(user.id), 'EUR')

    assert ParkingEntry.query.one().currency == 'EUR'


@pytest.mark.parametrize('payload', [
    {'currency': 'EUR', 'action': 'convert'},
    {'currency': 'GBP', 'action': 'relabel'},
    {'currency': 'CHF', 'action': 'keep'},
    {},
])
def test_an_unknown_action_or_currency_is_refused_without_changing_anything(client, auth_headers, legacy_garage, payload):
    user, _vehicle_row = legacy_garage

    response = client.post(REVIEW_URL, json=payload, headers=auth_headers(user.id))

    assert response.status_code == 400
    assert response.json['message_key'] == 'currencyReview.nothingToReview'
    assert TaxEntry.query.one().currency == 'EUR'


def test_the_review_requires_a_signed_in_account(client):
    assert client.get(REVIEW_URL).status_code == 401
    assert client.post(REVIEW_URL, json={'currency': 'EUR', 'action': 'relabel'}).status_code == 401


# FIX-040: a decision is about the records and the destination that were shown, and nothing else.

def _currencies():
    db.session.expire_all()
    return sorted(entry.currency for entry in Entry.query.all())


def test_a_decision_made_before_another_record_appeared_changes_nothing(client, auth_headers, legacy_garage):
    user, vehicle = legacy_garage
    headers = auth_headers(user.id)
    reviewed = _token(client, headers, 'EUR')
    db.session.add(FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=date(2026, 1, 10), amount=70, currency='EUR'))
    db.session.commit()

    response = _relabel(client, headers, 'EUR', reviewed)

    assert response.status_code == 409, response.json
    assert response.json['message_key'] == 'currencyReview.changed'
    assert response.json['groups'][0]['count'] == 3
    assert _currencies() == ['EUR', 'EUR', 'EUR', 'GBP']

    assert _relabel(client, headers, 'EUR', response.json['groups'][0]['review_token']).json['relabelled'] == 3


def test_a_decision_is_refused_when_one_record_was_swapped_for_another_of_the_same_date_and_amount(
        client, auth_headers, legacy_garage):
    """The count and the dates shown stay the same; only the records behind them differ."""
    user, vehicle = legacy_garage
    headers = auth_headers(user.id)
    before = _review(client, headers)['groups'][0]
    corrected_elsewhere = FuelEntry.query.filter_by(currency='EUR').one()
    corrected_elsewhere.currency = 'GBP'
    db.session.add(FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=corrected_elsewhere.date,
                             amount=corrected_elsewhere.amount, currency='EUR'))
    db.session.commit()
    after = _review(client, headers)['groups'][0]

    response = _relabel(client, headers, 'EUR', before['review_token'])

    assert _shown({'groups': [before]}) == _shown({'groups': [after]})
    assert response.status_code == 409
    assert _currencies().count('EUR') == 2


def test_a_decision_is_refused_when_the_accounts_currency_changed(client, auth_headers, legacy_garage):
    user, _vehicle_row = legacy_garage
    headers = auth_headers(user.id)
    reviewed = _token(client, headers, 'EUR')
    user.currency = 'RON'
    db.session.commit()

    response = _relabel(client, headers, 'EUR', reviewed)

    assert response.status_code == 409
    assert response.json['account_currency'] == 'RON'
    assert 'RON' not in _currencies()


def test_a_decision_is_refused_when_a_reviewed_record_was_edited(client, auth_headers, legacy_garage):
    user, _vehicle_row = legacy_garage
    headers = auth_headers(user.id)
    reviewed = _token(client, headers, 'EUR')
    edited = TaxEntry.query.one()
    edited.notes, edited.revision = 'edited in another tab', edited.revision + 1
    db.session.commit()

    assert _relabel(client, headers, 'EUR', reviewed).status_code == 409
    assert TaxEntry.query.one().currency == 'EUR'


def test_a_decision_is_refused_when_a_reviewed_expense_was_matched_to_a_statement(client, auth_headers, legacy_garage):
    user, _vehicle_row = legacy_garage
    headers = auth_headers(user.id)
    reviewed = _token(client, headers, 'EUR')
    matched = TaxEntry.query.one()
    batch = StatementBatch(user_id=user.id, name='Card', source_key='s' * 64, selection_hash='h' * 64)
    db.session.add(batch)
    db.session.flush()
    transaction = StatementTransaction(batch_id=batch.id, user_id=user.id, row_number=1, fingerprint='t' * 64,
                                       date=matched.date, amount=180, currency='EUR', vendor='DVLA')
    db.session.add(transaction)
    db.session.flush()
    db.session.add(StatementMatch(user_id=user.id, transaction_id=transaction.id, entry_id=matched.id,
                                  amount=180, entry_signature='e' * 64))
    db.session.commit()

    assert _relabel(client, headers, 'EUR', reviewed).status_code == 409
    assert _currencies().count('EUR') == 2


def test_a_decision_without_a_review_is_refused(client, auth_headers, legacy_garage):
    """What a page loaded before this rule sends."""
    user, _vehicle_row = legacy_garage

    response = client.post(REVIEW_URL, json={'currency': 'EUR', 'action': 'relabel'}, headers=auth_headers(user.id))

    assert response.status_code == 409
    assert _currencies().count('EUR') == 2


def _statement_row(user, entry):
    batch = StatementBatch(user_id=user.id, name='Card', source_key='s' * 64, selection_hash='h' * 64)
    db.session.add(batch)
    db.session.flush()
    transaction = StatementTransaction(batch_id=batch.id, user_id=user.id, row_number=1, fingerprint='t' * 64,
                                       date=entry.date, amount=entry.amount, currency='EUR', vendor='DVLA')
    db.session.add(transaction)
    db.session.commit()
    return transaction


def test_a_statement_match_after_the_relabel_is_refused_by_the_match(client, auth_headers, legacy_garage):
    """The other order of the two writers: the match checks the currency under its own lock."""
    from app.services.reconciliation import replace_matches
    user, _vehicle_row = legacy_garage
    expense = TaxEntry.query.one()
    row = _statement_row(user, expense)
    _relabel(client, auth_headers(user.id), 'EUR')
    db.session.refresh(expense)

    with pytest.raises(Exception):
        replace_matches(user.id, row, {'matches': [
            {'entry_id': expense.id, 'revision': expense.revision, 'amount': str(expense.amount)}]})
    db.session.rollback()

    assert StatementMatch.query.count() == 0 and TaxEntry.query.one().currency == 'GBP'


def test_a_relabel_waits_for_a_match_in_flight_and_then_asks_again(app, client, auth_headers, legacy_garage):
    """FIX-040 on PostgreSQL: both used to succeed, leaving a GBP expense matched to a EUR statement row."""
    if db.engine.dialect.name != 'postgresql':
        pytest.skip('Needs row locks between two connections')
    from concurrent.futures import ThreadPoolExecutor
    from sqlalchemy import insert, select
    user, _vehicle_row = legacy_garage
    headers = auth_headers(user.id)
    expense = TaxEntry.query.one()
    row = _statement_row(user, expense)
    reviewed = _token(client, headers, 'EUR')
    user_id, expense_id, row_id, amount = user.id, expense.id, row.id, expense.amount
    db.session.remove()

    matcher = db.engine.connect()
    match_in_flight = matcher.begin()
    matcher.execute(select(Entry.__table__.c.id).where(Entry.__table__.c.id == expense_id).with_for_update())
    matcher.execute(insert(StatementMatch.__table__).values(
        user_id=user_id, transaction_id=row_id, entry_id=expense_id, amount=amount, entry_signature='e' * 64))
    with ThreadPoolExecutor(max_workers=1) as pool:
        relabel = pool.submit(_relabel, client, headers, 'EUR', reviewed)
        with pytest.raises(TimeoutError):
            relabel.result(timeout=2)
        match_in_flight.commit()
        matcher.close()
        response = relabel.result(timeout=30)

    assert response.status_code == 409, response.json
    db.session.remove()
    assert db.session.get(Entry, expense_id).currency == 'EUR'
    assert StatementMatch.query.count() == 1
