"""FIX-068: a stored zero monthly budget reads back as zero, not as unset."""
import pytest

from app import db
from app.models import Vehicle


@pytest.mark.parametrize(('sent', 'read'), [(None, None), (0, 0.0), ('0.00', 0.0), (0.5, 0.5), (10, 10.0)])
def test_the_budget_reads_back_as_stored_in_creation_list_and_detail(client, user, auth_headers, sent, read):
    body = {'name': 'Budget car'} | ({} if sent is None else {'monthly_budget': sent})
    created = client.post('/api/vehicles', headers=auth_headers(user.id), json=body)
    assert created.status_code == 201, created.get_json()
    vehicle_id = created.get_json()['vehicle']['id']

    listed = {row['id']: row for row in client.get('/api/vehicles', headers=auth_headers(user.id)).get_json()['vehicles']}
    detail = client.get(f'/api/vehicles/{vehicle_id}', headers=auth_headers(user.id)).get_json()
    detail = detail.get('vehicle', detail)

    assert created.get_json()['vehicle']['monthly_budget'] == read
    assert listed[vehicle_id]['monthly_budget'] == read
    assert detail['monthly_budget'] == read


def test_the_model_serialises_zero_and_unset_apart(user):
    assert Vehicle(user_id=user.id, name='Zero', monthly_budget=0).to_dict()['monthly_budget'] == 0.0
    assert Vehicle(user_id=user.id, name='Unset').to_dict()['monthly_budget'] is None
