"""Finding acf_6508c689: vehicle text appears in the private PDF report as written, never read as ReportLab markup.

Before, the vehicle heading passed make, model, name and plate into Paragraph markup unescaped. An <img> tag there
made the report renderer open its source, a URL with no time limit or a file on the server, and embed the image in
the PDF. Ordinary names suffered too: 'A&B Transport' printed as 'A&B; Transport', and a stray closing tag such as
'Daily</b>' failed the whole report.
"""
import io
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from PIL import Image
from pypdf import PdfReader

VEHICLES_URL = '/api/vehicles'
REPORT_URL = '/api/reports/generate'
LOOPBACK = '127.0.0.1'
CREATED = 201
ANSWERED = 200
PLATE = 'AB12CDE'


def png_bytes():
    picture = io.BytesIO()
    Image.new('RGB', (1, 1)).save(picture, format='PNG')
    return picture.getvalue()


@pytest.fixture()
def image_server():
    requested = []
    picture = png_bytes()

    class ImageHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            requested.append(self.path)
            self.send_response(ANSWERED)
            self.send_header('Content-Type', 'image/png')
            self.send_header('Content-Length', str(len(picture)))
            self.end_headers()
            self.wfile.write(picture)

        def log_message(self, *arguments):
            pass

    server = ThreadingHTTPServer((LOOPBACK, 0), ImageHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f'http://{LOOPBACK}:{server.server_port}', requested
    server.shutdown()
    server.server_close()


def compact(text):
    return ''.join(text.split())


def heading(label):
    """Only the vehicle heading prints the plate after a dash; the info table and total row print the label as text."""
    return compact(f'{label} - {PLATE}')


def report_text(client, headers, vehicle):
    created = client.post(VEHICLES_URL, headers=headers, json={**vehicle, 'license_plate': PLATE})
    assert created.status_code == CREATED, created.get_json()
    vehicle_id = created.get_json()['vehicle']['id']
    report = client.post(REPORT_URL, headers=headers, json={'vehicle_ids': [vehicle_id]})
    assert report.status_code == ANSWERED, report.get_json()
    return compact(''.join(page.extract_text() for page in PdfReader(io.BytesIO(report.data)).pages))


def test_an_image_tag_in_a_vehicle_is_printed_not_fetched(client, user, auth_headers, image_server):
    address, requested = image_server
    tag = f'<img src="{address}/probe.png"/>'

    text = report_text(client, auth_headers(user.id), {'name': 'Daily', 'make': tag})

    assert requested == []
    # The owner's name leads; make and model follow it (FIX-277).
    assert heading(f'Daily ({tag})') in text


@pytest.mark.parametrize('name', ['A&B Transport', 'Daily</b>'])
def test_names_with_markup_characters_print_as_written(client, user, auth_headers, name):
    text = report_text(client, auth_headers(user.id), {'name': name})

    assert heading(name) in text
