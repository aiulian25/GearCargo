"""FIX-224: every matching document can be reached once, whatever is added or removed while paging."""
from datetime import datetime

import pytest

from app import db
from app.models import Attachment, Vehicle

SAME_INSTANT = datetime(2026, 3, 1, 12, 0, 0)
PAGE = 5


@pytest.fixture
def listing(client, user, auth_headers):
    vehicle = Vehicle(user_id=user.id, name='Van', make='Acme', model='Road', current_mileage=1, distance_unit='km')
    db.session.add(vehicle)
    db.session.commit()
    vehicle_id, headers = vehicle.id, auth_headers(user.id)

    def add(name, created_at=SAME_INSTANT):
        row = Attachment(user_id=user.id, vehicle_id=vehicle_id, filename=name, original_filename=name,
                         filepath=name, file_type='image/png', file_size=1, created_at=created_at)
        db.session.add(row)
        db.session.commit()
        return row.id

    def read(**query):
        response = client.get('/api/attachments', headers=headers,
                              query_string={'vehicle_id': vehicle_id, 'per_page': PAGE, **query})
        return response

    def every_id():
        """Follow the continuation to the end, as the page does."""
        body = read().get_json()
        ids = [row['id'] for row in body['attachments']]
        while body['has_more']:
            body = read(after_id=ids[-1]).get_json()
            ids += [row['id'] for row in body['attachments']]
        return ids

    return add, read, every_id


def test_files_stored_in_the_same_instant_are_each_listed_once_in_a_fixed_order(listing):
    add, read, every_id = listing
    stored = [add(f'scan{number}.png') for number in range(12)]

    assert every_id() == sorted(stored, reverse=True)
    numbered = [row['id'] for page in (1, 2, 3) for row in read(page=page).get_json()['attachments']]
    assert numbered == sorted(stored, reverse=True)


def test_a_file_added_while_paging_neither_repeats_nor_hides_another(listing):
    add, read, _ = listing
    stored = [add(f'scan{number}.png') for number in range(8)]
    first = [row['id'] for row in read().get_json()['attachments']]
    add('added-elsewhere.png', datetime(2026, 3, 2))

    rest = read(after_id=first[-1]).get_json()

    assert first + [row['id'] for row in rest['attachments']] == sorted(stored, reverse=True)
    assert (rest['has_more'], rest['total']) == (False, 9)


def test_a_file_removed_while_paging_hides_no_other(listing):
    add, read, _ = listing
    stored = [add(f'scan{number}.png') for number in range(8)]
    first = [row['id'] for row in read().get_json()['attachments']]
    db.session.delete(db.session.get(Attachment, first[0]))
    db.session.commit()

    rest = [row['id'] for row in read(after_id=first[-1]).get_json()['attachments']]

    assert rest == sorted(stored, reverse=True)[PAGE:]


def test_a_continuation_from_a_removed_file_asks_for_a_fresh_list(listing):
    add, read, _ = listing
    stored = [add(f'scan{number}.png') for number in range(8)]
    last_shown = sorted(stored, reverse=True)[PAGE - 1]
    db.session.delete(db.session.get(Attachment, last_shown))
    db.session.commit()

    refused = read(after_id=last_shown)

    assert (refused.status_code, refused.get_json()['code']) == (409, 'LIST_ANCHOR_GONE')


def test_a_continuation_keeps_the_search_and_another_account_cannot_anchor_on_it(listing, client, auth_headers):
    add, read, every_id = listing
    matching = [add(f'invoice{number}.png') for number in range(7)]
    add('other.png')

    body = read(q='invoice').get_json()
    rest = read(q='invoice', after_id=body['attachments'][-1]['id']).get_json()

    assert [row['id'] for row in body['attachments'] + rest['attachments']] == sorted(matching, reverse=True)
    from app.models import User
    stranger = User(username='stranger', email='stranger@example.invalid')
    stranger.set_password('Unbreached-Passphrase-4821')
    db.session.add(stranger)
    db.session.commit()
    assert client.get('/api/attachments', headers=auth_headers(stranger.id),
                      query_string={'after_id': matching[0]}).status_code == 409
