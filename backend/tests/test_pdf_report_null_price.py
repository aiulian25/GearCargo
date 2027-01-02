"""Regression tests for R4-09: the PDF report crashed on any fuel entry with no
price or volume.

`f"{entry.liters:.2f}L @ {entry.price_per_liter:.2f} ..."` raises TypeError on
None, and both columns are nullable — the fuel PUT clears them
(`routes/fuel.py:434,437`) and the LubeLog importer writes 0/None
(`services/lubelog_import.py:406-408`). One such row anywhere in the period made
`POST /reports/pdf` 500 for the whole vehicle.

Also pinned here: the odometer column is labelled with the VEHICLE's own
distance unit (a miles car was reported in "km"), and a vehicle with no
make/model never renders as "None None".
"""

import pytest

from datetime import timedelta

from app import db
from app.models import FuelEntry, ServiceEntry, User, Vehicle
from app.services.pdf_report_service import (
    generate_pdf_report,
    get_report_filename,
    get_vehicle_entries,
    get_period_dates,
)
from app.utils.timeutils import utc_today


def _user_with_vehicle(email, distance_unit='km', make='VW', model='Golf'):
    user = User(username=email.split('@')[0], email=email, is_active=True,
                currency='GBP')
    user.set_password('StrongPass123!')
    db.session.add(user)
    db.session.commit()
    vehicle = Vehicle(user_id=user.id, name='Daily', make=make, model=model,
                      distance_unit=distance_unit)
    db.session.add(vehicle)
    db.session.commit()
    return user, vehicle


def _fuel(user, vehicle, **overrides):
    entry = FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=utc_today(),
                      currency='GBP', **overrides)
    db.session.add(entry)
    db.session.commit()
    return entry


def _rows(vehicle, currency='GBP'):
    start, end, _label = get_period_dates('current_month')
    return get_vehicle_entries(vehicle, start, end, currency, None)


def test_pdf_renders_when_a_fill_up_has_no_volume_or_price(app):
    with app.app_context():
        user, vehicle = _user_with_vehicle('nullfuel@example.com')
        _fuel(user, vehicle, liters=None, price_per_liter=None,
              total_price=30, amount=30)

        buffer = generate_pdf_report(user, [vehicle], 'current_month')

    assert buffer.getvalue().startswith(b'%PDF')   # was: TypeError -> 500


def test_fuel_row_reads_cleanly_with_missing_values(app):
    with app.app_context():
        user, vehicle = _user_with_vehicle('partial@example.com')
        _fuel(user, vehicle, liters=None, price_per_liter=None,
              total_price=30, amount=30)
        _fuel(user, vehicle, liters=40, price_per_liter=None,
              total_price=60, amount=60)

        rows = _rows(vehicle)['fuel']

    assert rows[0]['description'] == '-'           # nothing known about the fill
    assert rows[1]['description'] == '40.00L'      # volume known, price not
    assert 'None' not in rows[0]['description'] + rows[1]['description']


def test_fuel_row_keeps_volume_and_price_when_both_are_present(app):
    """The normal case must be untouched by the null handling."""
    with app.app_context():
        user, vehicle = _user_with_vehicle('normal@example.com')
        _fuel(user, vehicle, liters=40, price_per_liter=1.5,
              total_price=60, amount=60)

        rows = _rows(vehicle)['fuel']

    assert rows[0]['description'] == '40.00L @ 1.500 GBP/L'
    assert rows[0]['amount'] == 60


def test_odometer_uses_the_vehicles_own_distance_unit(app):
    """A miles car was reported in km — wrong units on a maintenance record."""
    with app.app_context():
        user, vehicle = _user_with_vehicle('miles@example.com', distance_unit='miles')
        _fuel(user, vehicle, liters=10, price_per_liter=1.5, total_price=15,
              amount=15, odometer=52000)
        db.session.add(ServiceEntry(user_id=user.id, vehicle_id=vehicle.id,
                                    date=utc_today(), amount=100, odometer=52000,
                                    currency='GBP', service_type='oil_change'))
        db.session.commit()

        rows = _rows(vehicle)

    assert rows['fuel'][0]['odometer'] == '52,000 miles'
    assert rows['service'][0]['odometer'] == '52,000 miles'


def test_vehicle_label_never_renders_none(app):
    """`f"{make} {model}"` printed "None None" for a vehicle identified only by
    the name its owner gave it."""
    from app.services.pdf_report_service import vehicle_label

    with app.app_context():
        user, vehicle = _user_with_vehicle('nomake@example.com', make=None, model=None)
        _fuel(user, vehicle, liters=10, price_per_liter=1.5, total_price=15, amount=15)

        label = vehicle_label(vehicle)
        buffer = generate_pdf_report(user, [vehicle], 'current_month')
        filename = get_report_filename([vehicle], 'current_month')

    # Assert on the label itself — the raw PDF bytes contain ReportLab's own
    # structural tokens (e.g. "/PageMode /UseNone"), so grepping them is noise.
    assert label == 'Daily'
    assert 'None' not in filename
    assert 'Daily' in filename
    assert buffer.getvalue().startswith(b'%PDF')


# FIX-274: a fill restored without a currency is never shown in the viewer's currency.
def _fill(user, vehicle, currency, **fields):
    """A fill stored as a restore leaves it: the columns' defaults would supply a currency and a zero amount."""
    from sqlalchemy import update
    entry = FuelEntry(user_id=user.id, vehicle_id=vehicle.id, date=utc_today(), currency=currency or 'GBP', **fields)
    db.session.add(entry)
    db.session.commit()
    entries, fills = FuelEntry.__mapper__.base_mapper.local_table, FuelEntry.__table__
    db.session.execute(update(entries).where(entries.c.id == entry.id).values(currency=currency, amount=fields.get('amount')))
    db.session.execute(update(fills).where(fills.c.id == entry.id).values(total_price=fields.get('total_price')))
    db.session.commit()
    db.session.expire_all()
    return entry


def _rows_with_rates(vehicle, currency, rates):
    start, end, _label = get_period_dates('current_month')
    return get_vehicle_entries(vehicle, start, end, currency, rates)


@pytest.mark.parametrize('viewer_currency', ['GBP', 'EUR'])
def test_a_fill_without_a_currency_shows_its_price_without_one(app, viewer_currency):
    from app.services.pdf_report_service import _amount_cell
    with app.app_context():
        user, vehicle = _user_with_vehicle(f'no-currency-{viewer_currency}@example.invalid')
        _fill(user, vehicle, None, liters=10, price_per_liter=1.699, total_price=16.99, amount=16.99)

        row = _rows_with_rates(vehicle, viewer_currency, {'GBP': 0.8})['fuel'][0]

    assert row['description'].startswith('10.00L @ 1.699/L')
    assert 'GBP/L' not in row['description'] and 'EUR/L' not in row['description']
    assert row['amount'] is None
    assert _amount_cell(row) == 'Currency unknown'


# Rates are units per euro.
@pytest.mark.parametrize(('rates', 'amount', 'cell'), [
    ({'GBP': 0.8}, 16.0, '16.00'),
    ({}, None, 'Excluded (FX)'),
])
def test_a_fill_in_a_known_foreign_currency_names_it_with_or_without_a_rate(app, rates, amount, cell):
    from app.services.pdf_report_service import _amount_cell
    with app.app_context():
        user, vehicle = _user_with_vehicle(f'foreign-{len(rates)}@example.invalid')
        _fill(user, vehicle, 'EUR', liters=10, price_per_liter=2, total_price=20, amount=20)

        row = _rows_with_rates(vehicle, 'GBP', rates)['fuel'][0]

    assert row['description'].startswith('10.00L @ 2.000 EUR/L')
    assert row['amount'] == amount
    assert _amount_cell(row) == cell


def test_free_and_unpriced_fills_keep_their_own_cells(app):
    from app.services.pdf_report_service import _amount_cell
    with app.app_context():
        user, vehicle = _user_with_vehicle('free-and-unpriced@example.invalid')
        _fill(user, vehicle, 'GBP', liters=10, price_per_liter=0, total_price=0, amount=0)
        _fill(user, vehicle, 'GBP', liters=10, price_per_liter=None, total_price=None, amount=None)

        rows = _rows(vehicle)['fuel']

    assert [_amount_cell(row) for row in rows] == ['0.00', 'Unknown']


# FIX-275: both renderers print names in every supported language whole.
ROMANIAN_CAR = 'Mașina lui Țăndărică'
ROMANIAN_REPAIR = 'Șuruburi și plăcuțe de frână'


def _pdf_text(buffer):
    from io import BytesIO
    from pypdf import PdfReader
    return '\n'.join(page.extract_text() or '' for page in PdfReader(BytesIO(buffer.getvalue())).pages)


def test_the_private_report_keeps_romanian_and_spanish_letters(app):
    from app.models import RepairEntry
    with app.app_context():
        user, vehicle = _user_with_vehicle('letters@example.invalid', make=None, model=None)
        vehicle.name = ROMANIAN_CAR
        db.session.add(RepairEntry(user_id=user.id, vehicle_id=vehicle.id, date=utc_today(), amount=120,
                                   currency='GBP', description=ROMANIAN_REPAIR))
        _fill(user, vehicle, 'GBP', liters=10, price_per_liter=1.5, total_price=15, amount=15)
        db.session.commit()

        text = _pdf_text(generate_pdf_report(user, [vehicle], 'current_month'))

    assert ROMANIAN_CAR in text
    assert ROMANIAN_REPAIR in text
    assert '■' not in text


def test_without_the_font_pair_the_reports_still_render(app, tmp_path, monkeypatch):
    from app.services import pdf_report_service
    monkeypatch.setattr(pdf_report_service, 'REPORT_FONT_DIRECTORY', str(tmp_path))
    assert pdf_report_service.report_fonts() == ('Helvetica', 'Helvetica-Bold')
    with app.app_context():
        user, vehicle = _user_with_vehicle('fallback@example.invalid')
        _fill(user, vehicle, 'GBP', liters=10, price_per_liter=1.5, total_price=15, amount=15)

        assert generate_pdf_report(user, [vehicle], 'current_month').getvalue().startswith(b'%PDF')


# FIX-276: long descriptions and vehicle names stay inside their cells and on the page.
LONG_REPAIR = 'MORRIS MOTORWORKS MOTOR MOUNT REPLACEMENT AND SUBFRAME BUSH RENEWAL WITH ALIGNMENT CHECK'
LONG_NAME = 'Brighton fleet operations - replacement vehicle for weekend travel and staff transport'
UNBROKEN = 'X' * 120
PAGE_WIDTH = 595


def _text_runs(buffer):
    """(text, x, font size) of every text run the PDF draws."""
    from io import BytesIO
    from pypdf import PdfReader
    runs = []
    for page in PdfReader(BytesIO(buffer.getvalue())).pages:
        def visit(text, cm, tm, font, size):
            if text.strip():
                runs.append((text.strip(), tm[4] * cm[0] + cm[4], size * tm[0] if tm[0] else size))
        page.extract_text(visitor_text=visit)
    return runs


def test_long_text_wraps_inside_its_column_and_the_total_stays_on_the_page(app):
    from reportlab.pdfbase.pdfmetrics import stringWidth
    from app.models import RepairEntry
    from app.services.pdf_report_service import report_fonts
    with app.app_context():
        user, vehicle = _user_with_vehicle('layout@example.invalid', make=None, model=None)
        vehicle.name = LONG_NAME
        for description in (LONG_REPAIR, UNBROKEN):
            db.session.add(RepairEntry(user_id=user.id, vehicle_id=vehicle.id, date=utc_today(), amount=-1234567.89,
                                       odometer=123456, currency='GBP', description=description))
        db.session.commit()

        runs = _text_runs(generate_pdf_report(user, [vehicle], 'current_month'))

    regular, bold = report_fonts()
    odometer_starts = [x for text, x, _ in runs if text.startswith('123,456')]
    assert odometer_starts
    column_edge = min(odometer_starts)
    pieces = [(text, x) for text, x, _ in runs if text in LONG_REPAIR or text.startswith(('MORRIS', 'XXXX'))]
    assert pieces, 'the long descriptions were not found'
    for text, x in pieces:
        assert x + stringWidth(text, regular, 9) <= column_edge, text
    for text, x, size in runs:
        width = stringWidth(text, bold, 11)
        assert -1 <= x and x + min(width, stringWidth(text, regular, size)) <= PAGE_WIDTH + 1, text
    assert ''.join(text for text, _, _ in runs if 'Brighton' in text or 'staff' in text or 'weekend' in text)


# FIX-277: two cars of one model are told apart by the names their owner gave them.
def _yaris(user, name, repair):
    from app.models import RepairEntry
    vehicle = Vehicle(user_id=user.id, name=name, make='Toyota', model='Yaris')
    db.session.add(vehicle); db.session.flush()
    db.session.add(RepairEntry(user_id=user.id, vehicle_id=vehicle.id, date=utc_today(), amount=repair,
                               currency='GBP', description='Repair'))
    db.session.commit()
    return vehicle


def test_two_cars_of_one_model_are_named_in_headings_totals_and_filenames(app):
    with app.app_context():
        user, _ = _user_with_vehicle('yaris@example.invalid')
        blue, red = _yaris(user, 'Blue', 11), _yaris(user, 'Red', 22)

        text = ''.join(_pdf_text(generate_pdf_report(user, [blue, red], 'current_month')).split())
        names = {get_report_filename([car], 'current_month') for car in (blue, red)}

    assert 'TotalforBlue(ToyotaYaris):11.00GBP' in text
    assert 'TotalforRed(ToyotaYaris):22.00GBP' in text
    assert len(names) == 2 and any('Blue_Toyota_Yaris' in name for name in names)


def test_cars_that_still_read_alike_are_numbered(app):
    from app.services.pdf_report_service import report_vehicle_labels
    with app.app_context():
        user, _ = _user_with_vehicle('twins@example.invalid')
        first, second = _yaris(user, 'Fleet', 1), _yaris(user, 'Fleet', 2)

        labels = report_vehicle_labels([first, second])

    assert labels == {first.id: 'Fleet (Toyota Yaris) #1', second.id: 'Fleet (Toyota Yaris) #2'}


@pytest.mark.parametrize(('name', 'make', 'model', 'label'), [
    ('Daily', None, None, 'Daily'),
    ('Toyota Yaris', 'Toyota', 'Yaris', 'Toyota Yaris'),
    (None, 'Toyota', 'Yaris', 'Toyota Yaris'),
    ('A&B / "Work" car', 'Ford', None, 'A&B / "Work" car (Ford)'),
])
def test_the_label_leads_with_the_name_and_adds_what_it_does_not_say(app, name, make, model, label):
    from app.services.pdf_report_service import vehicle_label
    assert vehicle_label(Vehicle(name=name, make=make, model=model)) == label


def test_a_filename_keeps_only_safe_characters(app):
    with app.app_context():
        user, vehicle = _user_with_vehicle('safe-name@example.invalid', make=None, model=None)
        vehicle.name = 'A&B / "Work" car'
        db.session.commit()

        filename = get_report_filename([vehicle], 'current_month')

    assert filename.startswith('GearCargo_Report_A_B_Work_car_current-month_')
