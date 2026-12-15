"""Tests for F32 — PDF attachments get their text layer extracted into ocr_text.

PDF fixtures are built in-test with reportlab (already a dependency), which
writes a real %PDF header so uploads pass the magic-byte validation.
"""

import io

import pytest

from app import db
from app.models import Attachment

pytest.importorskip('pypdf')
from reportlab.pdfgen import canvas  # noqa: E402

from app.routes.attachments import _extract_pdf_text  # noqa: E402
from app.services.ocr_compute import extract_pdf_text  # noqa: E402


@pytest.fixture
def queued_tasks(monkeypatch):
    """Observe durable admission without substituting recognition or persistence."""
    from app.services import ocr_queue
    original = ocr_queue.enqueue_attachment
    tasks = []
    def enqueue(attachment, **kwargs):
        previous = attachment.ocr_state
        result = original(attachment, **kwargs)
        if result == 'queued' and previous not in ocr_queue.ACTIVE:
            tasks.append(attachment.id)
        return result
    monkeypatch.setattr(ocr_queue, 'enqueue_attachment', enqueue)
    return tasks


def _pdf_bytes(lines=('GARAGE INVOICE', 'TOTAL 42.50')):
    buf = io.BytesIO()
    c = canvas.Canvas(buf)
    y = 750
    for line in lines:
        c.drawString(100, y, line)
        y -= 20
    c.save()
    return buf.getvalue()


def _blank_pdf_bytes():
    buf = io.BytesIO()
    c = canvas.Canvas(buf)
    c.save()  # one empty page — no text layer, like a scanned image-only PDF
    return buf.getvalue()


def _upload(client, auth_headers, user_id, data_bytes, filename):
    return client.post(
        '/api/attachments',
        data={'file': (io.BytesIO(data_bytes), filename), 'category': 'receipt'},
        headers=auth_headers(user_id),
        content_type='multipart/form-data',
    )


def _run_queued(app, tasks):
    from app.services.ocr_queue import run_one
    previous = app.config['PROCESS_ROLE']
    app.config['PROCESS_ROLE'] = 'worker'
    try:
        for _ in tasks:
            assert run_one(app, 1)
    finally:
        app.config['PROCESS_ROLE'] = previous
    tasks.clear()


def test_extract_pdf_text_reads_text_layer(tmp_path):
    path = tmp_path / 'invoice.pdf'
    path.write_bytes(_pdf_bytes())
    text = _extract_pdf_text(str(path))
    assert text is not None
    assert 'TOTAL 42.50' in text


def test_extract_pdf_text_handles_no_text_layer_and_garbage(tmp_path):
    blank = tmp_path / 'blank.pdf'
    blank.write_bytes(_blank_pdf_bytes())
    assert _extract_pdf_text(str(blank)) is None

    garbage = tmp_path / 'garbage.pdf'
    garbage.write_bytes(b'%PDF-1.4 not really a pdf')
    assert _extract_pdf_text(str(garbage)) is None  # never raises


def test_pdf_upload_extracts_text_and_serves_ocr(app, client, user, auth_headers, queued_tasks):
    resp = _upload(client, auth_headers, user.id, _pdf_bytes(), 'invoice.pdf')
    assert resp.status_code == 201, resp.get_data(as_text=True)
    assert resp.get_json()['ocr_status'] == 'pending'   # PDFs queue like images
    att_id = resp.get_json()['attachment']['id']
    assert len(queued_tasks) == 1

    _run_queued(app, queued_tasks)

    ocr = client.get(f'/api/attachments/{att_id}/ocr', headers=auth_headers(user.id))
    assert ocr.status_code == 200                       # gate no longer image-only
    body = ocr.get_json()
    assert body['ocr_processed'] is True
    assert body['has_text'] is True
    assert 'TOTAL 42.50' in body['ocr_text']

    with app.app_context():
        assert 'TOTAL 42.50' in db.session.get(Attachment, att_id).ocr_text

    # Global search finds the PDF's contents with a snippet.
    results = client.get('/api/search?q=TOTAL', headers=auth_headers(user.id)).get_json()
    flat = str(results)
    assert 'ocr_snippet' in flat and 'TOTAL 42.50' in flat


def test_scanned_pdf_degrades_to_no_text(app, client, user, auth_headers, queued_tasks):
    resp = _upload(client, auth_headers, user.id, _blank_pdf_bytes(), 'scan.pdf')
    att_id = resp.get_json()['attachment']['id']
    _run_queued(app, queued_tasks)

    body = client.get(f'/api/attachments/{att_id}/ocr',
                      headers=auth_headers(user.id)).get_json()
    assert body['ocr_processed'] is True
    assert body['has_text'] is False


def test_retry_routes_pdf_to_pdf_task(app, client, user, auth_headers, queued_tasks):
    resp = _upload(client, auth_headers, user.id, _pdf_bytes(), 'invoice.pdf')
    att_id = resp.get_json()['attachment']['id']
    _run_queued(app, queued_tasks)

    retry = client.post(f'/api/attachments/{att_id}/ocr/retry',
                        headers=auth_headers(user.id))
    assert retry.status_code == 202
    assert len(queued_tasks) == 1
    assert db.session.get(Attachment, queued_tasks[0]).is_pdf
    _run_queued(app, queued_tasks)

    body = client.get(f'/api/attachments/{att_id}/ocr',
                      headers=auth_headers(user.id)).get_json()
    assert body['has_text'] is True


MAPPED_GLYPH = 1


def _font_map_pdf_bytes(mapped_glyph_unicode):
    """One page drawing 'TOTAL', MAPPED_GLYPH and ' 42.50' in a font whose ToUnicode map gives
    MAPPED_GLYPH the UTF-16 code units `mapped_glyph_unicode` (hex) and maps printable ASCII to itself."""
    font_map = (b'/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapType 2 def '
                b'1 begincodespacerange <0000> <FFFF> endcodespacerange '
                b'1 beginbfchar <%04X> <%b> endbfchar '
                b'1 beginbfrange <0020> <007E> <0020> endbfrange endcmap end end') % (MAPPED_GLYPH, mapped_glyph_unicode)
    glyphs = f'TOTAL{chr(MAPPED_GLYPH)} 42.50'.encode('utf-16-be').hex().encode()
    content = b'BT /F1 12 Tf 20 360 Td <' + glyphs + b'> Tj ET'
    objects = [
        b'<< /Type /Catalog /Pages 2 0 R >>',
        b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] '
        b'/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
        b'<< /Type /Font /Subtype /Type0 /BaseFont /Receipt /Encoding /Identity-H '
        b'/DescendantFonts [6 0 R] /ToUnicode 7 0 R >>',
        b'<< /Length %d >>\nstream\n%b\nendstream' % (len(content), content),
        b'<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Receipt '
        b'/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> >>',
        b'<< /Length %d >>\nstream\n%b\nendstream' % (len(font_map), font_map),
    ]
    document, offsets = bytearray(b'%PDF-1.4\n'), []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(document))
        document += b'%d 0 obj\n%b\nendobj\n' % (number, body)
    table_offset = len(document)
    document += b'xref\n0 %d\n0000000000 65535 f \n' % (len(objects) + 1)
    document += b''.join(b'%010d 00000 n \n' % offset for offset in offsets)
    document += b'trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n' % (len(objects) + 1, table_offset)
    return bytes(document)


@pytest.mark.parametrize('surrogate', [b'D800', b'DBFF', b'DC00', b'DFFF'])
def test_extract_pdf_text_drops_a_lone_surrogate_from_a_font_map(tmp_path, surrogate):
    # A lone surrogate has no UTF-8 form, so the OCR child could not print its result.
    path = tmp_path / 'broken-font-map.pdf'
    path.write_bytes(_font_map_pdf_bytes(surrogate))
    assert extract_pdf_text(str(path)) == 'TOTAL 42.50'


def test_extract_pdf_text_keeps_a_surrogate_pair_as_its_character(tmp_path):
    path = tmp_path / 'emoji-font-map.pdf'
    path.write_bytes(_font_map_pdf_bytes(b'D83DDE00'))
    assert extract_pdf_text(str(path)) == 'TOTAL\U0001F600 42.50'


def test_pdf_whose_font_map_names_a_lone_surrogate_still_gets_its_text(
        app, client, user, auth_headers, queued_tasks):
    response = _upload(client, auth_headers, user.id, _font_map_pdf_bytes(b'D800'), 'receipt.pdf')
    assert response.status_code == 201, response.get_data(as_text=True)
    attachment_id = response.get_json()['attachment']['id']
    _run_queued(app, queued_tasks)

    body = client.get(f'/api/attachments/{attachment_id}/ocr',
                      headers=auth_headers(user.id)).get_json()
    assert body['ocr_processed'] is True
    assert body['ocr_text'] == 'TOTAL 42.50'
