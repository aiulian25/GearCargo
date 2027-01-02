"""Make a new image-only PDF from the visible pages of an attachment.

Only rendered RGB pixels pass from Poppler into the new document. In particular
we never import a source page, its resources, or any of its object graph.
"""
from io import BytesIO
import os
from pathlib import Path
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory, TemporaryFile


MAX_INPUT_BYTES = 10 * 1024 * 1024
MAX_OUTPUT_BYTES = 16 * 1024 * 1024
MAX_PAGES = 20
MAX_PAGE_PIXELS = 8_000_000
MAX_TOTAL_PIXELS = 84_000_000
RENDER_DPI = 180
TIMEOUT_SECONDS = 12


class CleanPdfError(ValueError):
    pass


def export_clean_pdf(source: str, destination: str) -> None:
    """Create a new file in the caller's private staging directory."""
    from app.services.decoder_slots import decoder_slot

    with decoder_slot():
        try:
            with open(source, 'rb') as original, open(destination, 'xb') as output:
                try:
                    _run_worker(original, output)
                except BaseException:
                    Path(destination).unlink(missing_ok=True)
                    raise
        except (OSError, ValueError, subprocess.TimeoutExpired):
            raise CleanPdfError('Could not create a clean PDF copy.') from None


def _run_worker(original, output):
    if not 0 < os.fstat(original.fileno()).st_size <= MAX_INPUT_BYTES:
        raise ValueError
    # The worker and renderer share a deadline and a process group.
    # Neither needs the app environment or source path. Poppler does need somewhere to write its
    # font cache: the application user has none, and its complaint about that reads as a render error.
    with TemporaryDirectory(prefix='clean-pdf-cache-') as font_cache, subprocess.Popen(
        [sys.executable, '-I', __file__],
        stdin=original, stdout=output, stderr=subprocess.DEVNULL,
        start_new_session=True, env={'PATH': os.defpath, 'LC_ALL': 'C', 'XDG_CACHE_HOME': font_cache},
    ) as process:
        try:
            result = process.wait(timeout=TIMEOUT_SECONDS)
        except BaseException:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            raise
    if result or not 0 < output.tell() <= MAX_OUTPUT_BYTES:
        raise ValueError


def _read_pages(pixels):
    from PIL import Image
    from pypdf import PdfReader, PdfWriter

    writer = PdfWriter()
    writer.metadata = None  # Omit even the default producer.
    remaining = MAX_TOTAL_PIXELS
    total_bytes = 0
    # Poppler emits consecutive binary PPM images. Read exactly one page at
    # a time, checking its dimensions before allocating a pixel buffer.
    while header := pixels.readline(16):
        if len(writer.pages) >= MAX_PAGES or header != b'P6\n':
            raise ValueError
        width, height = map(int, pixels.readline(40).split())
        count = width * height
        if (min(width, height) < 1 or max(width, height) > 12000
                or count > min(MAX_PAGE_PIXELS, remaining) or pixels.readline(16) != b'255\n'):
            raise ValueError
        remaining -= count
        page = BytesIO()
        with Image.frombytes('RGB', (width, height), pixels.read(count * 3)) as rendered:
            rendered.save(page, format='PDF', resolution=RENDER_DPI, quality=92,
                          title=None, creationDate=None, modDate=None)
        total_bytes += page.tell()
        if total_bytes > MAX_OUTPUT_BYTES:
            raise ValueError
        # Only parse Pillow's new single-page PDF. Copying these pages into a
        # fresh writer also excludes the encoder's PDF header comments.
        writer.add_page(PdfReader(page).pages[0])
        writer.reset_translation()
    if not writer.pages:
        raise ValueError
    return writer


def _render():
    import resource

    # Set limits here, before importing codecs. Poppler inherits them too.
    signal.alarm(TIMEOUT_SECONDS + 1)
    resource.setrlimit(resource.RLIMIT_AS, (256 * 1024 * 1024,) * 2)
    resource.setrlimit(resource.RLIMIT_CPU, (8, 8))
    resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_OUTPUT_BYTES,) * 2)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    # An extra page makes oversized documents fail rather than silently
    # returning just their first MAX_PAGES pages. Use the visible crop box.
    with TemporaryFile() as diagnostics, subprocess.Popen(
        ['pdftoppm', '-cropbox', '-r', str(RENDER_DPI), '-l', str(MAX_PAGES + 1), '-'],
        stdout=subprocess.PIPE, stderr=diagnostics,
    ) as renderer:
        try:
            writer = _read_pages(renderer.stdout)
            renderer.wait()
        except BaseException:
            renderer.kill()
            raise
        # Poppler can report a rendering error and still exit successfully.
        diagnostics.seek(0)
        warnings = diagnostics.read(65537)
        if renderer.returncode or len(warnings) > 65536 or b'error' in warnings.lower():
            raise ValueError
    writer.write(sys.stdout.buffer)


if __name__ == '__main__':
    _render()
