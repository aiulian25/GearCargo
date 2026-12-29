"""Owner-only exports must never return the underlying upload as a clean copy."""
from io import BytesIO
from pathlib import Path

import pytest
from PIL import Image, PngImagePlugin
from pypdf import PdfReader
from reportlab.pdfgen.canvas import Canvas
from werkzeug.http import parse_options_header

from app import db
from app.models import Attachment, User
from app.services import decoder_slots


PRIVATE = 'internal-expenses.example.invalid'


def _receipt(ext):
    data = BytesIO()
    if ext == 'pdf':
        pdf = Canvas(data, pagesize=(200, 100))
        pdf.setAuthor(PRIVATE)
        pdf.setTitle(PRIVATE)
        for page in (1, 2):
            pdf.drawString(20, 50, f'Receipt {page}')
            pdf.linkURL(f'https://{PRIVATE}/expense', (10, 40, 90, 60))
            pdf.showPage()
        pdf.save()
    else:
        image = Image.new('RGB', (120, 80), 'blue')
        exif = Image.Exif()
        exif[274] = 6
        exif[315] = PRIVATE
        info = PngImagePlugin.PngInfo()
        info.add_text('Comment', PRIVATE)
        image.save(data, format='JPEG' if ext == 'jpg' else 'PNG',
                   pnginfo=info, exif=exif, comment=PRIVATE.encode())
    assert PRIVATE.encode() in data.getvalue()
    return data.getvalue()


def _upload(client, auth, ext='jpg'):
    original = _receipt(ext)
    response = client.post('/api/attachments', headers=auth, data={
        'file': (BytesIO(original), f'{PRIVATE}.{ext}'),
        'category': 'receipt',
        'description': PRIVATE,
    }, content_type='multipart/form-data')
    assert response.status_code == 201, response.json
    return response.json['attachment']['id'], original


@pytest.mark.parametrize('ext,mime', [('jpg', 'image/jpeg'), ('png', 'image/png'), ('pdf', 'application/pdf')])
def test_clean_download_is_a_disposable_copy_and_original_is_unchanged(
        client, user, auth_headers, ext, mime):
    auth = auth_headers(user.id)
    aid, original = _upload(client, auth, ext)
    before = db.session.execute(db.select(Attachment.__table__)).mappings().one()
    path = Path(before['filepath'])
    stored = set(path.parent.iterdir())

    response = client.get(f'/api/attachments/{aid}/clean-download', headers=auth)

    assert response.status_code == 200, response.json
    assert response.mimetype == mime
    assert parse_options_header(response.headers['Content-Disposition']) == (
        'attachment', {'filename': f'attachment.{ext}'})
    assert response.cache_control.private and response.cache_control.no_store
    assert 'ETag' not in response.headers and 'Last-Modified' not in response.headers
    for marker in (PRIVATE, before['filename'], str(path)):
        assert marker not in str(response.headers)
        assert marker.encode() not in response.data
    if ext == 'pdf':
        document = PdfReader(BytesIO(response.data), strict=True)
        assert document.metadata is None and document.xmp_metadata is None
        assert len(document.pages) == 2
        for page in document.pages:
            assert len(page.images) == 1 and not page.annotations
            assert page.images[0].image.getextrema()[0][0] < 100  # ink on both pages
    else:
        with Image.open(BytesIO(response.data)) as clean:
            assert Image.MIME[clean.format] == mime and clean.size == (80, 120)
            assert not clean.getexif()
            assert not {'comment', 'Comment', 'xmp', 'icc_profile'} & clean.info.keys()
    response.close()

    # Includes the revision and all OCR fields. No second record or file.
    assert db.session.execute(db.select(Attachment.__table__)).mappings().one() == before
    assert set(path.parent.iterdir()) == stored and path.read_bytes() == original
    with client.get(f'/api/attachments/{aid}/download', headers=auth) as raw:
        assert raw.status_code == 200
        assert raw.data == original
        assert parse_options_header(raw.headers['Content-Disposition'])[1]['filename'] == f'{PRIVATE}.{ext}'


def test_clean_download_requires_owner_and_an_existing_file(client, user, auth_headers):
    auth = auth_headers(user.id)
    aid, _ = _upload(client, auth)
    other = User(username='other', email='other@example.invalid')
    other.set_password('FixturePassword123!')
    db.session.add(other)
    db.session.commit()
    url = f'/api/attachments/{aid}/clean-download'
    assert client.get(url).status_code == 401
    assert client.get(url, headers=auth_headers(other.id)).status_code == 404
    assert client.get(f'/api/attachments/{aid + 1}/clean-download', headers=auth).status_code == 404
    Path(db.session.get(Attachment, aid).filepath).unlink()
    assert client.get(url, headers=auth).status_code == 404


@pytest.mark.parametrize('ext', ['jpg', 'pdf'])
@pytest.mark.parametrize('failure,status', [('corrupt', 422), ('busy', 503)])
def test_clean_download_fails_closed(client, user, auth_headers, monkeypatch, ext, failure, status):
    auth = auth_headers(user.id)
    aid, _ = _upload(client, auth, ext)
    path = Path(db.session.get(Attachment, aid).filepath)
    if failure == 'corrupt':
        path.write_bytes(PRIVATE.encode())
    else:
        def busy():
            raise decoder_slots.DecoderBusy()

        monkeypatch.setattr(decoder_slots, 'decoder_slot', busy)
    before = path.read_bytes()

    response = client.get(f'/api/attachments/{aid}/clean-download', headers=auth)

    assert response.status_code == status and response.is_json
    assert 'Content-Disposition' not in response.headers
    assert PRIVATE.encode() not in response.data and str(path).encode() not in response.data
    assert path.read_bytes() == before
