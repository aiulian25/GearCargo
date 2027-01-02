"""FIX-162: a car without a model year keeps none through a rename, and a year can be cleared."""
import pytest

from app import db
from app.models import Vehicle


@pytest.mark.parametrize('stored, sent, kept', [(None, None, None), (2001, 2001, 2001), (2001, None, None)])
def test_a_rename_keeps_or_clears_the_year_as_sent(client, user, auth_headers, stored, sent, kept):
    vehicle = Vehicle(user_id=user.id, name='Acme Road', year=stored)
    db.session.add(vehicle)
    db.session.commit()
    headers = auth_headers(user.id)

    saved = client.put(f'/api/vehicles/{vehicle.id}', headers=headers, json={'name': 'Renamed', 'year': sent})

    assert saved.status_code == 200, saved.json
    assert client.get(f'/api/vehicles/{vehicle.id}', headers=headers).json['year'] == kept
