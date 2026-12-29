"""Exercise real image exports in the isolated decoder, including animated files."""
import pytest
from PIL import Image, PngImagePlugin

from app.services.image_decoder import ImageDecodeError, export_clean_image


PRIVATE = 'private.example.invalid'


@pytest.mark.parametrize('fmt', ['JPEG', 'PNG', 'WEBP', 'HEIF'])
def test_clean_copy_orients_pixels_removes_metadata_and_preserves_source(tmp_path, fmt):
    if fmt == 'HEIF':
        from pillow_heif import register_heif_opener
        register_heif_opener()
    source = tmp_path / 'source'
    destination = tmp_path / 'copy'
    photo = Image.new('RGB', (80, 50), 'blue')
    photo.paste('red', (0, 0, 40, 50))
    exif = Image.Exif()
    exif[274] = 6  # clockwise
    exif[315] = PRIVATE
    info = PngImagePlugin.PngInfo()
    info.add_text('Comment', PRIVATE)
    photo.save(source, format=fmt, exif=exif.tobytes(), xmp=PRIVATE.encode(),
               icc_profile=PRIVATE.encode(), comment=PRIVATE.encode(), pnginfo=info)
    assert PRIVATE.encode() in source.read_bytes()
    with source.open('ab') as stream:
        stream.write(b'trailing-data')
    before = source.read_bytes()

    mime = export_clean_image(source, destination)

    assert source.read_bytes() == before
    assert PRIVATE.encode() not in destination.read_bytes()
    assert b'trailing-data' not in destination.read_bytes()
    with Image.open(destination) as clean:
        assert mime == Image.MIME[clean.format]
        assert clean.format == ('JPEG' if fmt in ('JPEG', 'HEIF') else 'PNG')
        assert clean.size == (50, 80)
        assert clean.getpixel((20, 20))[0] > 220
        assert clean.getpixel((20, 60))[2] > 220
        assert not clean.getexif()
        assert not {'icc_profile', 'xmp', 'comment', 'Comment'} & clean.info.keys()


@pytest.mark.parametrize('fmt', ['PNG', 'GIF', 'WEBP'])
def test_clean_copy_preserves_animation_timing_transparency_and_pixels(tmp_path, fmt):
    source = tmp_path / 'source'
    destination = tmp_path / 'copy'
    first = Image.new('RGBA', (40, 24), (15, 3, 3, 0))
    first.paste('red', (0, 0, 20, 24))
    second = Image.new('RGBA', first.size, 'blue')
    info = PngImagePlugin.PngInfo()
    info.add_text('Comment', PRIVATE)
    first.save(source, format=fmt, save_all=True, append_images=[second], loop=0, lossless=True,
               duration=[50, 100], comment=PRIVATE.encode(), xmp=PRIVATE.encode(), pnginfo=info)
    assert PRIVATE.encode() in source.read_bytes()
    with Image.open(source) as original:
        assert original.convert('RGBA').getpixel((30, 10))[3] == 0

    assert export_clean_image(source, destination) == 'image/png'

    assert PRIVATE.encode() not in destination.read_bytes()
    with Image.open(destination) as clean:
        assert clean.n_frames == 2
        assert clean.info['loop'] == 0
        assert clean.info['duration'] == 50
        assert clean.getpixel((10, 10))[0] > 220
        assert clean.getpixel((30, 10))[3] == 0
        clean.seek(1)
        assert clean.info['duration'] == 100
        assert clean.getpixel((30, 10))[2] > 220


def test_clean_copy_rejects_invalid_images_without_returning_the_original(tmp_path):
    source = tmp_path / 'invalid'
    destination = tmp_path / 'copy'
    source.write_bytes(b'invalid')
    with pytest.raises(ImageDecodeError):
        export_clean_image(source, destination)
    assert not destination.exists()


def test_clean_copy_discards_hidden_pixels_and_keeps_partial_alpha(tmp_path):
    source = tmp_path / 'receipt.png'
    destination = tmp_path / 'copy'
    photo = Image.new('RGBA', (40, 30), (81, 75, 72, 0))
    photo.putpixel((0, 0), (60, 80, 120, 128))
    photo.save(source)

    assert export_clean_image(source, destination) == 'image/png'
    with Image.open(destination) as clean:
        assert clean.getpixel((0, 0)) == (60, 80, 120, 128)
        assert clean.getpixel((0, 1)) == (0, 0, 0, 0)


def test_clean_copy_rejects_excessive_frames_before_writing(tmp_path):
    source = tmp_path / 'receipt.gif'
    destination = tmp_path / 'copy'
    frames = [Image.new('RGB', (2, 2), (i, 0, 0)) for i in range(101)]
    frames[0].save(source, save_all=True, append_images=frames[1:], duration=10, optimize=False)
    with pytest.raises(ImageDecodeError, match='frame limit'):
        export_clean_image(source, destination)
    assert not destination.exists()


def test_clean_copy_cannot_overwrite_the_source(tmp_path):
    source = tmp_path / 'receipt.jpg'
    Image.new('RGB', (40, 30)).save(source, comment=PRIVATE.encode())
    before = source.read_bytes()
    with pytest.raises(ImageDecodeError):
        export_clean_image(source, source)
    assert source.read_bytes() == before
