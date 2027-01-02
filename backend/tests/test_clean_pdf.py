"""Exercise the real Poppler-to-image-to-PDF path used for sharing."""
from contextlib import contextmanager
from io import BytesIO

import pytest
from pypdf import PdfReader, PdfWriter
from reportlab.pdfgen.canvas import Canvas

from app.services import clean_pdf, decoder_slots


def _invoice(source):
    buf = BytesIO()
    canvas = Canvas(buf, pagesize=(200, 120))
    canvas.setAuthor('private-author')
    canvas.setTitle('private-title')
    canvas.setFillColorRGB(1, 0, 0)
    canvas.rect(0, 0, 100, 120, fill=1, stroke=0)
    canvas.setFillColorRGB(0, 0, 1)
    canvas.rect(100, 0, 100, 120, fill=1, stroke=0)
    canvas.linkURL('https://private-app.invalid/receipt', (0, 0, 25, 25))
    canvas.showPage()
    canvas.drawString(10, 30, 'TOTAL 42.50')
    canvas.highlightAnnotation('private-comment', (20, 60, 60, 80), Color=[1, 1, 0])
    canvas.showPage()
    canvas.save()

    doc = PdfWriter(clone_from=buf)
    doc.pages[0].rotate(90)
    doc.pages[1].cropbox.upper_right = (120, 100)
    doc.xmp_metadata = b'<xml>private-metadata</xml>'
    doc.add_attachment('private-filename.txt', b'private-data')
    doc.write(source)


def test_clean_pdf_only_carries_visible_pixels(tmp_path):
    source, copy = tmp_path / 'private-original.pdf', tmp_path / 'copy.pdf'
    _invoice(source)
    before = source.read_bytes()
    assert PdfReader(source).metadata.author == 'private-author'
    assert b'private-metadata' in before and b'private-data' in before

    clean_pdf.export_clean_pdf(source, copy)

    assert source.read_bytes() == before
    assert b'private-' not in copy.read_bytes()
    doc = PdfReader(copy, strict=True)
    assert doc.metadata is None and doc.xmp_metadata is None
    assert '/ID' not in doc.trailer and not doc.attachments
    assert len(doc.pages) == 2
    for page in doc.pages:
        assert page.extract_text() == '' and not page.annotations
        assert len(page.images) == 1
        assert '/Metadata' not in page
        assert not {'exif', 'xmp', 'icc_profile', 'comment'} & page.images[0].image.info.keys()

    rotated, cropped = doc.pages
    assert tuple(rotated.mediabox) == (0, 0, 120, 200)
    image = rotated.images[0].image
    assert image.getpixel((50, 50))[0] > 230
    assert image.getpixel((50, image.height - 50))[2] > 230
    assert tuple(cropped.mediabox) == (0, 0, 120, 100)
    image = cropped.images[0].image
    r, g, b = image.getpixel((image.width // 3, image.height * 3 // 10))
    assert r > 200 and g > 200 and b < 80  # visible yellow highlight
    assert image.crop((0, image.height // 2, image.width, image.height)).getextrema()[0][0] < 40


@pytest.mark.parametrize('case', ['unreadable', 'encrypted', 'pages', 'size', 'timeout'])
def test_rejection_never_returns_original_or_partial_document(tmp_path, monkeypatch, case):
    source, copy = tmp_path / 'private.pdf', tmp_path / 'copy.pdf'
    if case == 'unreadable':
        source.write_bytes(b'%PDF-1.7\nunreadable')
    else:
        doc = PdfWriter()
        for _ in range(clean_pdf.MAX_PAGES + 1 if case == 'pages' else 1):
            doc.add_blank_page(width=40, height=50)
        if case == 'encrypted':
            doc.encrypt('test-only')
        if case == 'size':
            monkeypatch.setattr(clean_pdf, 'MAX_INPUT_BYTES', 10)
        if case == 'timeout':
            monkeypatch.setattr(clean_pdf, 'TIMEOUT_SECONDS', 0)
        doc.write(source)
    before = source.read_bytes()
    with pytest.raises(clean_pdf.CleanPdfError) as error:
        clean_pdf.export_clean_pdf(source, copy)
    assert 'private' not in str(error.value)
    assert source.read_bytes() == before
    assert not copy.exists()


def test_busy_pdf_export_defers_without_creating_copy(tmp_path, monkeypatch):
    @contextmanager
    def busy():
        raise decoder_slots.DecoderBusy()
        yield

    monkeypatch.setattr(decoder_slots, 'decoder_slot', busy)
    with pytest.raises(decoder_slots.DecoderBusy):
        clean_pdf.export_clean_pdf(tmp_path / 'original.pdf', tmp_path / 'copy.pdf')
    assert not list(tmp_path.iterdir())


def test_clean_pdf_never_overwrites_source(tmp_path):
    source = tmp_path / 'original.pdf'
    _invoice(source)
    before = source.read_bytes()
    with pytest.raises(clean_pdf.CleanPdfError):
        clean_pdf.export_clean_pdf(source, source)
    assert source.read_bytes() == before


def test_page_pixel_budget_checked_before_reading_pixel_data(monkeypatch):
    monkeypatch.setattr(clean_pdf, 'MAX_PAGE_PIXELS', 24)
    stream = BytesIO(b'P6\n5 5\n255\n' + bytes(75))
    with pytest.raises(ValueError):
        clean_pdf._read_pages(stream)
    assert len(stream.read()) >= 75


# FIX-218: the renderer gets a font cache folder of its own, and it is gone afterwards.
def test_renderer_gets_a_private_font_cache_that_is_removed(tmp_path, monkeypatch):
    seen = {}
    real_popen = clean_pdf.subprocess.Popen

    def recording_popen(command, **options):
        seen['cache'] = options['env']['XDG_CACHE_HOME']
        seen['existed'] = clean_pdf.Path(seen['cache']).is_dir()
        seen['environment'] = set(options['env'])
        return real_popen(command, **options)

    monkeypatch.setattr(clean_pdf.subprocess, 'Popen', recording_popen)
    monkeypatch.setenv('HOME', '/nonexistent')
    monkeypatch.delenv('XDG_CACHE_HOME', raising=False)
    source = tmp_path / 'source.pdf'
    _invoice(source)

    clean_pdf.export_clean_pdf(str(source), str(tmp_path / 'clean.pdf'))

    assert len(PdfReader(tmp_path / 'clean.pdf').pages) == 2
    assert seen['existed'] and not clean_pdf.Path(seen['cache']).exists()
    assert seen['environment'] == {'PATH', 'LC_ALL', 'XDG_CACHE_HOME'}
