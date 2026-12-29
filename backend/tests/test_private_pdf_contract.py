"""FIX-029: the private PDF is an English, tables-only report whatever the account language."""
import inspect
from io import BytesIO

import pytest
from pypdf import PdfReader

from app import db
from app.models import FuelEntry, ServiceEntry
from app.services.pdf_report_service import generate_pdf_report
from app.utils.timeutils import utc_today
from tests.test_attachment_parent_consistency import car

LANGUAGES = ['en', 'es', 'ro']
ENGLISH_TITLE = 'Vehicle Expense Report'
ENGLISH_PERIOD = 'Report Period:'
# What a drawn chart or an embedded picture other than the logo would add to a page.
LOGO_IMAGES = 1


def report(client, auth_headers, user, vehicle):
    response = client.post('/api/reports/generate', headers=auth_headers(user.id),
                           json={'vehicle_ids': [vehicle.id], 'period': 'current_month'})
    assert response.status_code == 200, response.get_data(as_text=True)
    assert response.mimetype == 'application/pdf'
    return PdfReader(BytesIO(response.data))


def text(reader):
    return ' '.join(' '.join(page.extract_text().split()) for page in reader.pages)


def spend(user, vehicle):
    db.session.add_all([
        FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=utc_today(), currency='GBP', liters=30,
                  price_per_liter=1.5, total_price=45, amount=45),
        ServiceEntry(user_id=user.id, vehicle_id=vehicle.id, date=utc_today(), currency='GBP', amount=80, title='Service'),
    ])
    db.session.commit()


@pytest.mark.parametrize('language', LANGUAGES)
@pytest.mark.parametrize('populated', [False, True], ids=['empty', 'populated'])
def test_the_report_is_in_english_for_every_account_language(client, user, auth_headers, language, populated):
    user.language = language
    user.currency = 'GBP'
    db.session.commit()
    vehicle = car(user)
    if populated:
        spend(user, vehicle)
    content = text(report(client, auth_headers, user, vehicle))
    assert ENGLISH_TITLE in content and ENGLISH_PERIOD in content
    assert f"{ENGLISH_PERIOD} {utc_today().strftime('%B %Y')}" in content


def test_every_language_gives_the_same_report(client, user, auth_headers):
    user.currency = 'GBP'
    vehicle = car(user)
    spend(user, vehicle)
    reports = []
    for language in LANGUAGES:
        user.language = language
        db.session.commit()
        reports.append(text(report(client, auth_headers, user, vehicle)))
    assert reports[0] == reports[1] == reports[2]


def test_the_report_has_tables_and_no_chart(client, user, auth_headers):
    user.currency = 'GBP'
    db.session.commit()
    vehicle = car(user)
    spend(user, vehicle)
    reader = report(client, auth_headers, user, vehicle)
    assert sum(len(page.images) for page in reader.pages) <= LOGO_IMAGES
    assert '125.00' in text(reader)


def test_the_renderer_takes_no_language():
    assert 'language' not in inspect.signature(generate_pdf_report).parameters
