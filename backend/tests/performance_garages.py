"""Reusable, test-only B01 data. See docs/PERFORMANCE_GARAGES.md."""
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from itertools import batched
from random import Random

import pytest
from PIL import Image, ImageDraw

from app import db
from app.models import (Attachment, ConsumableEntry, FuelEntry, InsurancePolicy,
                        ParkingEntry, RepairEntry, ServiceEntry, TaxEntry, User, Vehicle)
from app.models import consumable, insurance
from app.routes import checklists, fuel, insurance as insurance_routes, vehicles
from app.services import currency, due, expense_ledger, expense_views
from app.services.fuel_efficiency import measure_fills
from app.utils import timeutils


SEED = 20260615
NOW = datetime(2026, 6, 15, 12)
TODAY = NOW.date()
TIMESTAMPS = dict(created_at=NOW, updated_at=NOW)
EXPIRY_DAYS = (1, 7, 14, 21, 29, 30, 31, 60, 90, 180)


@dataclass(frozen=True)
class Profile:
    vehicles: int
    rows_per_vehicle: int
    policies: int = 0
    full_garage: bool = False
    fuel_only: bool = False
    distant_anchor: bool = False


PROFILES = {
    'empty': Profile(0, 0),
    'small': Profile(1, 100, 1, full_garage=True),
    'large': Profile(10, 1000, 10, full_garage=True),
    'timeline': Profile(1, 200),
    'policies': Profile(10, 0, 10),
    'ledger': Profile(1, 1001, 4),
    'fuel_frequent': Profile(1, 10000, fuel_only=True),
    'fuel_distant': Profile(1, 10000, fuel_only=True, distant_anchor=True),
}


@dataclass(frozen=True)
class Garage:
    profile: str
    owner_id: int
    vehicle_ids: tuple[int, ...]
    archived_id: int | None
    other_owner_id: int
    other_vehicle_id: int | None


class _Clock(datetime):
    @classmethod
    def now(cls, tz=None):
        return NOW.replace(tzinfo=timezone.utc).astimezone(tz) if tz else NOW


def _fixed_inputs(monkeypatch):
    # Patch the imported names at their read sites. Auth, expiry of signed media
    # and performance timers must keep using real time.
    for module in (timeutils, vehicles, checklists, insurance_routes, fuel, due, expense_ledger,
                   expense_views, insurance, consumable):
        monkeypatch.setattr(module, 'utc_today', lambda: TODAY)
    for module in (vehicles, checklists, due):
        monkeypatch.setattr(module, 'datetime', _Clock)
    for module in (vehicles, currency, fuel):
        monkeypatch.setattr(module, 'get_rates_cached', lambda app: {'GBP': 0.8, 'USD': 2})


def _expenses(vehicle, profile, rng):
    """Assign dates oldest first, with three-way ties across mixed timeline pages."""
    count = profile.rows_per_vehicle
    for index in range(count):
        kind = 0 if profile.fuel_only else index % 6
        age = count - 1 - index
        day = TODAY - timedelta(days=age if profile.fuel_only else age // 3)
        fields = dict(user_id=vehicle.user_id, vehicle_id=vehicle.id, date=day,
                      odometer=1000 + 100 * index, title=f'Expense {index + 1}',
                      currency=('GBP', 'EUR', 'USD')[(index // 2 + vehicle.display_order) % 3],
                      **TIMESTAMPS)
        if kind == 0:
            litres = rng.randint(15, 35)
            amount = litres * Decimal('1.50')
            full = (not profile.fuel_only or index in (0, count - 1)
                    or (not profile.distant_anchor and index % 2 == 1))
            row = FuelEntry(**fields, liters=litres, full_tank=full, station='Station',
                            price_per_liter=Decimal('1.50'), amount=amount, total_price=amount)
        else:
            fields['amount'] = Decimal(rng.randint(1000, 9000)) / 100
            if kind == 1:
                row = ServiceEntry(**fields, service_type='oil_change', service_types=['oil_change'],
                                   next_due_date=TODAY + timedelta(days=7) if age < 6 else None)
            elif kind == 2:
                row = RepairEntry(**fields, repair_type='brakes', repair_types=['brakes'])
            elif kind == 3:
                row = TaxEntry(**fields, tax_type='road_tax', paid_date=day)
            elif kind == 4:
                row = ParkingEntry(**fields, parking_type='garage', location='City centre')
            else:
                row = ConsumableEntry(**fields, consumable_type='wipers', install_date=day)
        yield row


def _history(vehicle, profile, rng):
    # Derive before insert so partial tanks span flushes and updated_at stays fixed.
    rows = list(_expenses(vehicle, profile, rng))
    fills = (row for row in rows if isinstance(row, FuelEntry))
    for entry, measured in measure_fills(fills, vehicle.distance_unit):
        entry.trip_distance = measured.distance
        entry.fuel_efficiency = measured.efficiency
    for batch in batched(rows, 250):
        db.session.add_all(batch)
        db.session.flush()
    if profile.full_garage:
        return [next(row for row in reversed(rows) if isinstance(row, FuelEntry)), rows[-1]]


def _media(root, vehicle, receipt_entries, rng):
    # Separate synthetic photos from receipt storage, just as the two serving
    # routes do. The random pixels make larger files cost more to transfer.
    width, height = (320, 180) if vehicle.display_order == 0 else (1920, 1080)
    photo = root / vehicle.photo.lstrip('/')
    photo.parent.mkdir(parents=True, exist_ok=True)
    image = Image.frombytes('RGB', (width, height), rng.randbytes(width * height * 3))
    image.save(photo, quality=85)

    for row in receipt_entries:
        path = root / 'attachments' / str(vehicle.user_id) / f'receipt-{row.id}.png'
        path.parent.mkdir(parents=True, exist_ok=True)
        text = f'{row.title}\nTOTAL {row.amount:.2f} {row.currency}'
        receipt = Image.new('RGB', (300, 120), 'white')
        ImageDraw.Draw(receipt).multiline_text((12, 12), text, fill='black')
        receipt.save(path)
        db.session.add(Attachment(
            user_id=vehicle.user_id, vehicle_id=vehicle.id, entry_id=row.id,
            filename=path.name, original_filename=path.name, filepath=str(path),
            category='receipt', file_type='image/png', file_size=path.stat().st_size,
            ocr_processed=True, ocr_state='done', ocr_text=text, **TIMESTAMPS))


def seed_garage(app, monkeypatch, tmp_path, profile='small', *, seed=SEED):
    """Populate a fresh test app once. Return IDs, never attached objects."""
    spec = PROFILES[profile]
    if not app.testing:
        raise RuntimeError('Performance garages require a disposable test app')
    with app.app_context():
        if User.query.first() is not None:
            raise RuntimeError('Performance garages require an empty test database')
        _fixed_inputs(monkeypatch)
        root = tmp_path / 'garage'
        (root / 'app').mkdir(parents=True)
        (root / 'attachments').mkdir()
        monkeypatch.setattr(app, 'root_path', str(root / 'app'))
        monkeypatch.setitem(app.config, 'UPLOAD_FOLDER', str(root / 'attachments'))

        owner, other = [
            User(username=name, email=f'{name}@example.invalid', is_active=True,
                 password_hash='not a login', currency='GBP', **TIMESTAMPS)
            for name in ('garage', 'other')
        ]
        db.session.add_all([owner, other])
        db.session.flush()
        last_reading = 1000 + 100 * (spec.rows_per_vehicle - 1) if spec.rows_per_vehicle else 0
        cars = [
            Vehicle(user_id=owner.id, name=f'Car {i + 1:02}', display_order=i,
                    distance_unit='miles' if i % 2 else 'km',
                    current_mileage=last_reading,
                    photo=f'/uploads/vehicles/car-{i + 1}.jpg' if spec.full_garage else None,
                    **TIMESTAMPS)
            for i in range(spec.vehicles)
        ]
        db.session.add_all(cars)
        db.session.flush()
        for car in cars:
            receipts = _history(car, spec, Random(seed + car.display_order))
            if receipts:
                _media(root, car, receipts, Random(seed + 100 + car.display_order))
        for index in range(spec.policies):
            db.session.add(InsurancePolicy(
                user_id=owner.id, vehicle_id=cars[index % len(cars)].id,
                provider=f'Insurer {index + 1}', premium=100, currency='GBP',
                payment_frequency='annual', start_date=TODAY - timedelta(days=180),
                end_date=TODAY + timedelta(days=EXPIRY_DAYS[index]), **TIMESTAMPS))

        archived = foreign = None
        if spec.full_garage:
            # Deliberately conspicuous amounts outside the active owner's totals.
            archived = Vehicle(user_id=owner.id, name='Archived', archived=True,
                               archived_at=NOW, **TIMESTAMPS)
            foreign = Vehicle(user_id=other.id, name='Other garage', **TIMESTAMPS)
            db.session.add_all([archived, foreign])
            db.session.flush()
            for car, amount in ((archived, 88888), (foreign, 99999)):
                db.session.add(ParkingEntry(user_id=car.user_id, vehicle_id=car.id,
                                            title=car.name, amount=amount, currency='GBP',
                                            date=TODAY, parking_type='garage', **TIMESTAMPS))
        result = Garage(profile, owner.id, tuple(car.id for car in cars),
                        archived.id if archived else None, other.id, foreign.id if foreign else None)
        db.session.commit()
    return result


@pytest.fixture
def performance_garage(app, monkeypatch, tmp_path, request):
    """Select a named profile via pytest's indirect parametrization."""
    return seed_garage(app, monkeypatch, tmp_path, getattr(request, 'param', 'small'))
