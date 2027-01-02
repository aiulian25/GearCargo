"""FIX-222: an upload keeps the type its content was checked against, whatever its name is written in."""
import io

import pytest
from reportlab.pdfgen.canvas import Canvas

from app import db
from app.models import Attachment
from app.routes.attachments import display_name_for_upload
from tests.test_heic_upload import _heic_bytes, _jpeg_bytes


def _pdf_bytes():
    buffer = io.BytesIO()
    canvas = Canvas(buffer, pagesize=(200, 120))
    canvas.drawString(10, 30, 'TOTAL 42.50')
    canvas.save()
    return buffer.getvalue()


KINDS = {
    'jpg': (_jpeg_bytes, 'image/jpeg', '.jpg'),
    'pdf': (_pdf_bytes, 'application/pdf', '.pdf'),
    'heic': (_heic_bytes, 'image/jpeg', '.jpg'),
}
STEMS = {'scan': 'scan', '票据': 'document', '🧾': 'document'}


@pytest.mark.parametrize('extension', KINDS)
@pytest.mark.parametrize('stem', STEMS)
def test_upload_is_typed_scanned_and_named_whatever_script_its_name_uses(client, user, auth_headers, stem, extension):
    make_bytes, stored_type, stored_suffix = KINDS[extension]

    response = client.post('/api/attachments', headers=auth_headers(user.id), content_type='multipart/form-data',
                           data={'file': (io.BytesIO(make_bytes()), f'{stem}.{extension}'), 'category': 'receipt'})

    assert response.status_code == 201, response.get_data(as_text=True)
    stored = db.session.get(Attachment, response.get_json()['attachment']['id'])
    assert (stored.original_filename, stored.file_type) == (f'{STEMS[stem]}.{extension}', stored_type)
    assert stored.filename.endswith(stored_suffix) and stored.filepath.endswith(stored_suffix)
    assert stored.ocr_state == 'queued'
    assert stored.is_pdf == (extension == 'pdf') and stored.is_image == (extension != 'pdf')


@pytest.mark.parametrize('supplied, extension, kept', [
    ('my.receipt.v2.pdf', 'pdf', 'my.receipt.v2.pdf'),
    ('Scan 001.JPG', 'jpg', 'Scan_001.JPG'),
    ('.pdf', 'pdf', 'document.pdf'),
    ('票据.收据.pdf', 'pdf', 'document.pdf'),
    ('Reçu 票据.pdf', 'pdf', 'Recu_.pdf'),
])
def test_display_name_always_ends_in_the_checked_extension(supplied, extension, kept):
    assert display_name_for_upload(supplied, extension) == kept
