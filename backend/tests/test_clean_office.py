"""Use real OpenDocument packages and the renderer shipped in the image."""
from io import BytesIO
from pathlib import Path
import zipfile

from pypdf import PdfReader
import pytest

from app import db
from app.models import Attachment
from app.services import clean_office, clean_pdf


def _document(extension):
    kind, body = {
        'odt': ('text', '<text:p>Expense for May</text:p>'),
        'ods': ('spreadsheet', '''<table:table table:name="Expenses"><table:table-row>
          <table:table-cell office:value-type="string"><text:p>Expense for May</text:p></table:table-cell>
          </table:table-row></table:table>'''),
        'odp': ('presentation', '''<draw:page draw:name="Page 1">
          <draw:frame svg:width="10cm" svg:height="3cm" svg:x="2cm" svg:y="2cm">
          <draw:text-box><text:p>Expense for May</text:p></draw:text-box></draw:frame>
          </draw:page>'''),
    }[extension]
    mime = f'application/vnd.oasis.opendocument.{kind}'
    document = BytesIO()
    with zipfile.ZipFile(document, 'w') as archive:
        archive.writestr('mimetype', mime)
        archive.writestr('META-INF/manifest.xml', f'''
        <manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">
          <manifest:file-entry manifest:full-path="/" manifest:media-type="{mime}"/>
          <manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>
          <manifest:file-entry manifest:full-path="meta.xml" manifest:media-type="text/xml"/>
        </manifest:manifest>''')
        archive.writestr('meta.xml', '''
        <office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
          xmlns:dc="http://purl.org/dc/elements/1.1/">
          <office:meta><dc:creator>private-author</dc:creator></office:meta>
        </office:document-meta>''')
        archive.writestr('content.xml', f'''
        <office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
          xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
          xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
          xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"
          xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" office:version="1.2">
          <office:body><office:{kind}>{body}</office:{kind}></office:body>
        </office:document-content>''')
    return document.getvalue()


@pytest.mark.parametrize('ext', ['odt', 'ods', 'odp'])
def test_office_copy_contains_only_visible_page_images(client, user, auth_headers, ext):
    auth = auth_headers(user.id)
    original = _document(ext)
    result = client.post('/api/attachments', headers=auth, data={
        'file': (BytesIO(original), f'private-payroll.{ext}'),
    })
    assert result.status_code == 201
    attachment_id = result.json['attachment']['id']
    path = Path(db.session.get(Attachment, attachment_id).filepath)
    with client.get(f'/api/attachments/{attachment_id}/clean-download', headers=auth) as response:
        assert response.status_code == 200, response.json
        assert response.headers['Content-Disposition'] == 'attachment; filename=attachment.pdf'
        assert response.mimetype == 'application/pdf'
        assert b'private-' not in response.data
        pdf = PdfReader(BytesIO(response.data), strict=True)
        assert not pdf.attachments and not pdf.metadata and not pdf.xmp_metadata
        assert len(pdf.pages) == 1
        page = pdf.pages[0]
        assert not page.extract_text() and not page.annotations
        assert len(page.images) == 1 and page.images[0].image.getextrema()[0][0] < 100
    assert path.read_bytes() == original


def test_office_fails_closed_on_missing_renderer_or_unsupported_type(monkeypatch, tmp_path):
    source = tmp_path / 'input.odt'
    source.write_bytes(_document('odt'))
    monkeypatch.setenv('GEARCARGO_LIBREOFFICE_PROGRAM', str(tmp_path / 'missing'))
    with pytest.raises(OSError):
        clean_office.render_office(source, '.odt', tmp_path)
    with pytest.raises(clean_pdf.CleanPdfError):
        clean_office.render_office(source, '.zip', tmp_path)
    assert not (tmp_path / 'document.pdf').exists()


@pytest.mark.parametrize('suffix', ['.doc', '.xlsx', '.docx'])
def test_corrupt_office_file_never_becomes_a_text_dump(tmp_path, suffix):
    source = tmp_path / 'source'
    if suffix == '.doc':
        source.write_bytes(bytes.fromhex('d0cf11e0a1b11ae1') + b'private author')
    else:
        with zipfile.ZipFile(source, 'w') as archive:
            archive.writestr('docProps/core.xml', 'private author')
    with pytest.raises(clean_pdf.CleanPdfError):
        clean_office.render_office(source, suffix, tmp_path)
    assert not (tmp_path / 'document.pdf').exists()
