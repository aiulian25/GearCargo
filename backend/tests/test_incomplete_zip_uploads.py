"""FIX-248: a cut-short ZIP gets the same actionable 400 from every selector, and nothing is kept."""
from io import BytesIO
import zipfile

import pytest

from app.models import Backup, Vehicle
from app.services.import_budget import NOT_A_ZIP

CUT_SHORT = b'PK\x03\x04\x14\x00'


def _complete_zip():
    buffer = BytesIO()
    with zipfile.ZipFile(buffer, 'w') as archive:
        archive.writestr('backup_data.json', '{"vehicles": []}')
    return buffer.getvalue()


@pytest.mark.parametrize('url, fields', [
    ('/api/backup/import', {'merge_mode': 'merge'}),
    ('/api/backup/import/lubelog', {'preview': 'true'}),
    ('/api/backup/upload', {}),
])
def test_a_cut_short_zip_is_an_actionable_input_error_everywhere(client, user, auth_headers, url, fields):
    answer = client.post(url, headers=auth_headers(user.id), content_type='multipart/form-data',
                         data={'file': (BytesIO(CUT_SHORT), 'backup.zip'), **fields})

    assert answer.status_code == 400, answer.get_json()
    assert NOT_A_ZIP in str(answer.get_json())
    assert Vehicle.query.count() == 0 and Backup.query.count() == 0


def test_a_genuine_server_fault_keeps_its_own_status(client, user, auth_headers, monkeypatch):
    monkeypatch.setattr('app.services.import_budget.open_archive',
                        lambda stream: (_ for _ in ()).throw(RuntimeError('disk on fire')))
    answer = client.post('/api/backup/import', headers=auth_headers(user.id), content_type='multipart/form-data',
                         data={'file': (BytesIO(_complete_zip()), 'backup.zip'), 'merge_mode': 'merge'})
    assert answer.status_code == 500
