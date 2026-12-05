"""Input of an unexpected kind is refused with a 400 or 409, never a 500 (audit L-6).

PostgreSQL stores no NUL character in text and keeps file names to their column, so such input failed in the
database on the released image; SQLite, used here, stores both, which is why the tests check the answer and
what was stored. The CSP report and security-answer cases of the finding are covered by test_csp_report and
test_security_questions_removed.
"""
from io import BytesIO

import pytest
from PIL import Image

from app import db
from app.models import Attachment, User, Vehicle

NUL_TEXT = 'a\x00b'
INVALID_TEXT_KEY = 'validation.invalidText'
TAXES_URL = '/api/taxes'
ATTACHMENTS_URL = '/api/attachments'
ADMIN_USERS_URL = '/api/admin/users'
TEMPORARY_PASSWORD = 'Temporary-Pass-4821'
NESTING_BEYOND_THE_PARSER = 100_000
ORIGINAL_FILENAME_LENGTH = 255


def png_file(name):
    image = BytesIO()
    Image.new('RGB', (8, 8)).save(image, 'PNG')
    image.seek(0)
    return image, name


def tax(**fields):
    return {'tax_type': 'road_tax', 'amount': 1, 'date': '2026-03-01', **fields}


@pytest.fixture()
def vehicle_id(app, user):
    with app.app_context():
        vehicle = Vehicle(user_id=user.id, name='Probe car')
        db.session.add(vehicle)
        db.session.commit()
        return vehicle.id


@pytest.fixture()
def administrator(app):
    with app.app_context():
        account = User(username='administrator', email='administrator@example.invalid', is_active=True, is_admin=True)
        account.set_password(TEMPORARY_PASSWORD)
        db.session.add(account)
        db.session.commit()
        return account.id


@pytest.mark.parametrize('send', [
    lambda client, headers, car: client.post(TAXES_URL, headers=headers, json=tax(vehicle_id=car, notes=NUL_TEXT)),
    lambda client, headers, car: client.post(TAXES_URL, headers=headers, json=tax(vehicle_id=car, **{NUL_TEXT: 'x'})),
    lambda client, headers, car: client.get(f'{ATTACHMENTS_URL}?search={NUL_TEXT}', headers=headers),
    lambda client, headers, car: client.post(ATTACHMENTS_URL, headers=headers,
                                             data={'file': png_file('receipt.png'), 'description': NUL_TEXT}),
    lambda client, headers, car: client.get(f'/api/vehicles/{car}\x00', headers=headers),
], ids=['json-value', 'json-key', 'query', 'form-field', 'path'])
def test_a_nul_character_is_refused_wherever_it_comes(client, user, auth_headers, vehicle_id, send):
    response = send(client, auth_headers(user.id), vehicle_id)

    assert response.status_code == 400, response.get_json()
    assert response.get_json()['message_key'] == INVALID_TEXT_KEY


def test_json_nested_beyond_the_parser_is_refused(client, user, auth_headers):
    body = '[' * NESTING_BEYOND_THE_PARSER + ']' * NESTING_BEYOND_THE_PARSER

    response = client.post(TAXES_URL, headers=auth_headers(user.id), data=body, content_type='application/json')

    assert response.status_code == 400


def test_an_attachment_with_a_long_name_keeps_its_extension_within_the_column(app, client, user, auth_headers):
    response = client.post(ATTACHMENTS_URL, headers=auth_headers(user.id),
                           data={'file': png_file('n' * 300 + '.png')})

    assert response.status_code == 201, response.get_json()
    with app.app_context():
        name = db.session.get(Attachment, response.get_json()['attachment']['id']).original_filename
    assert len(name) == ORIGINAL_FILENAME_LENGTH and name.endswith('.png')


def create_account(client, auth_headers, administrator, **fields):
    payload = {'email': 'driver@example.invalid', 'password': TEMPORARY_PASSWORD, **fields}
    return client.post(ADMIN_USERS_URL, headers=auth_headers(administrator, is_admin=True), json=payload)


def test_an_administrator_cannot_reuse_a_user_name(client, auth_headers, administrator):
    assert create_account(client, auth_headers, administrator, username='driver').status_code == 201

    response = create_account(client, auth_headers, administrator, email='other@example.invalid', username='driver')

    assert response.status_code == 409, response.get_json()
    assert response.get_json()['message_key'] == 'auth.usernameOrEmailTaken'


def test_a_blank_user_name_comes_from_the_address_as_on_registration(app, client, auth_headers, administrator):
    """The administration screen sends an empty user name when the field is left blank."""
    first = create_account(client, auth_headers, administrator, username='')
    second = create_account(client, auth_headers, administrator, email='second@example.invalid', username='')

    assert (first.status_code, second.status_code) == (201, 201), second.get_json()
    with app.app_context():
        assert {account.username for account in User.query.filter(User.id != administrator)} == {'driver', 'second'}


@pytest.mark.parametrize('fields, message_key', [
    ({'email': 'not-an-address'}, 'validation.invalidEmail'),
    ({'email': 5}, INVALID_TEXT_KEY),
    ({'password': ['a', 'list']}, INVALID_TEXT_KEY),
    ({'display_name': {'first': 'Ann'}}, INVALID_TEXT_KEY),
], ids=['not-an-address', 'number-as-address', 'list-as-password', 'object-as-name'])
def test_an_administrator_cannot_create_an_account_from_malformed_fields(client, auth_headers, administrator,
                                                                        fields, message_key):
    response = create_account(client, auth_headers, administrator, **fields)

    assert response.status_code == 400, response.get_json()
    assert response.get_json()['message_key'] == message_key
