"""Deleting an expense deletes its documents only when asked (audit L-12).

Before, every delete kept the documents silently: their entry link was cleared and they stayed under the
vehicle. Now `?documents=delete` deletes them with the record and queues their files for the deletion
cleanup; without it they stay, as the confirmation says. A policy's document stays when another policy, such as its renewal, uses it too.
"""
import os
from datetime import date
from io import BytesIO

import pytest
from PIL import Image

from app import db
from app.models import Attachment, InsurancePolicy, Vehicle
from app.services.deletion import cleanup_pending

DELETE_DOCUMENTS = {'documents': 'delete'}
ATTACHMENTS_URL = '/api/attachments'
EXPENSES = {
    'fuel': {'liters': 30, 'price_per_liter': 1.5, 'total_price': 45, 'mileage': 1000},
    'services': {'service_type': 'oil_change', 'service_types': ['oil_change'], 'amount': 45},
    'repairs': {'repair_type': 'brakes', 'amount': 45, 'description': 'Brake pads'},
    'taxes': {'tax_type': 'road_tax', 'amount': 45},
    'parking': {'parking_type': 'hourly', 'amount': 4, 'location': 'Centre'},
    'consumables': {'consumable_type': 'wipers', 'amount': 20},
}


def png_file():
    image = BytesIO()
    Image.new('RGB', (8, 8)).save(image, 'PNG')
    image.seek(0)
    return image, 'receipt.png'


@pytest.fixture()
def vehicle_id(app, user):
    with app.app_context():
        vehicle = Vehicle(user_id=user.id, name='Receipt car')
        db.session.add(vehicle)
        db.session.commit()
        return vehicle.id


def attach(client, headers, **parent):
    response = client.post(ATTACHMENTS_URL, headers=headers, data={'file': png_file(), **parent})
    assert response.status_code == 201, response.get_json()
    return response.get_json()['attachment']['id']


def expense_with_document(client, headers, vehicle_id, kind):
    response = client.post(f'/api/{kind}', headers=headers,
                           json={'vehicle_id': vehicle_id, 'date': '2026-06-01', **EXPENSES[kind]})
    assert response.status_code == 201, response.get_json()
    entry_id = (response.get_json().get('entry') or response.get_json())['id']
    return entry_id, attach(client, headers, vehicle_id=str(vehicle_id), entry_id=str(entry_id))


def stored_document(app, attachment_id):
    with app.app_context():
        attachment = db.session.get(Attachment, attachment_id)
        return attachment and (attachment.entry_id, os.path.exists(attachment.filepath), attachment.filepath)


@pytest.mark.parametrize('kind', EXPENSES)
def test_documents_go_with_the_expense_when_asked(app, client, user, auth_headers, vehicle_id, kind):
    headers = auth_headers(user.id)
    entry_id, attachment_id = expense_with_document(client, headers, vehicle_id, kind)
    _, _, path = stored_document(app, attachment_id)

    response = client.delete(f'/api/{kind}/{entry_id}', headers=headers, query_string=DELETE_DOCUMENTS)

    assert response.status_code == 200, response.get_json()
    assert stored_document(app, attachment_id) is None
    with app.app_context():
        cleanup_pending()  # the scheduled deletion cleanup, every five minutes
    assert not os.path.exists(path)


@pytest.mark.parametrize('kind', EXPENSES)
def test_documents_stay_under_the_vehicle_otherwise(app, client, user, auth_headers, vehicle_id, kind):
    headers = auth_headers(user.id)
    entry_id, attachment_id = expense_with_document(client, headers, vehicle_id, kind)

    assert client.delete(f'/api/{kind}/{entry_id}', headers=headers).status_code == 200

    entry_link, file_kept, _ = stored_document(app, attachment_id)
    assert entry_link is None and file_kept


def policy_with_document(app, client, headers, user, vehicle_id, renewals=0):
    with app.app_context():
        policies = [InsurancePolicy(user_id=user.id, vehicle_id=vehicle_id, provider=f'Insurer {index}', premium=100,
                                    start_date=date(2026, 1, 1), end_date=date(2026, 12, 31))
                    for index in range(1 + renewals)]
        db.session.add_all(policies)
        db.session.commit()
        policy_ids = [policy.id for policy in policies]
    attachment_id = attach(client, headers, vehicle_id=str(vehicle_id), entry_id=str(policy_ids[0]),
                           category='insurance_document')
    with app.app_context():
        for policy_id in policy_ids:  # a renewal copies its predecessor's document link
            db.session.get(InsurancePolicy, policy_id).document_attachment_id = attachment_id
        db.session.commit()
    return policy_ids, attachment_id


def test_a_policy_document_goes_with_the_policy_when_asked(app, client, user, auth_headers, vehicle_id):
    headers = auth_headers(user.id)
    (policy_id,), attachment_id = policy_with_document(app, client, headers, user, vehicle_id)

    response = client.delete(f'/api/insurance/{policy_id}', headers=headers, query_string=DELETE_DOCUMENTS)

    assert response.status_code == 200, response.get_json()
    assert response.get_json()['documents_kept'] == 0
    assert stored_document(app, attachment_id) is None


def test_a_document_another_policy_uses_stays_and_is_reported(app, client, user, auth_headers, vehicle_id):
    headers = auth_headers(user.id)
    (policy_id, renewal_id), attachment_id = policy_with_document(app, client, headers, user, vehicle_id, renewals=1)

    response = client.delete(f'/api/insurance/{policy_id}', headers=headers, query_string=DELETE_DOCUMENTS)

    assert response.status_code == 200, response.get_json()
    assert response.get_json()['documents_kept'] == 1
    assert stored_document(app, attachment_id) is not None
    with app.app_context():
        assert db.session.get(InsurancePolicy, renewal_id).document_attachment_id == attachment_id
