"""
GearCargo - Generic CSV Import / Export (F01)

Human-readable, Excel-openable CSV export and import for fuel / charging / service / repair /
tax / parking history. Complements the JSON/ZIP backup (full fidelity) and the
LubeLog importer (vendor-specific) with a portable, GDPR-friendly format users can
open in a spreadsheet.

Design notes
------------
* Export is read-only and per entry-type; columns are a curated, stable subset.
* Import is the inverse of export: the same headers round-trip. Unknown columns
  are ignored; rows are validated individually and a per-row error report is
  returned (no single bad row aborts the whole import).
* `vehicle_id` is required on every import row and is verified to belong to the
  authenticated user (ownership enforcement — never trust the CSV).
* Source IDs identify exact repeats. Identity-free rows use file + row position,
  so equal-cost rows remain distinct. Similar content is review information.
"""

import csv
import io
from datetime import date, datetime
from decimal import Decimal

from sqlalchemy import null

from app import db
from app.services.charging import session_cost, validate_session
from app.services.domain_validation import validate_field
from app.utils.entryparse import parse_amount, parse_optional_int, InvalidFieldError
from app.utils.units import distance_unit
from app.models import (
    ChargingEntry, ElectricReview, FuelEntry, ServiceEntry, RepairEntry, TaxEntry, ParkingEntry,
    ConsumableEntry, Vehicle,
)
from app.models.fuel import is_pending_electric

# Entry type -> model class. These are the user-facing CSV "types".
TYPE_MODELS = {
    'fuel': FuelEntry,
    'charging': ChargingEntry,
    'service': ServiceEntry,
    'repair': RepairEntry,
    'tax': TaxEntry,
    'parking': ParkingEntry,
    'consumable': ConsumableEntry,
}

# Columns shared by every entry type: (csv_header, model_attr, kind).
# `kind` drives both export formatting and import parsing/coercion.
_COMMON = [
    ('vehicle_id', 'vehicle_id', 'int'),
    ('date', 'date', 'date'),
    ('odometer', 'odometer', 'int'),
    ('amount', 'amount', 'float'),
    ('currency', 'currency', 'str'),
    ('title', 'title', 'str'),
    ('description', 'description', 'str'),
    ('notes', 'notes', 'str'),
]

# Type-specific columns appended after the common ones.
_EXTRA = {
    'charging': [
        ('distance_unit', '_distance_unit', 'str'),
        ('energy_kwh', 'energy_kwh', 'float'),
        ('energy_basis', 'energy_basis', 'str'),
        ('measurement_point', 'measurement_point', 'str'),
        ('tariff_per_kwh', 'tariff_per_kwh', 'float'),
        ('fixed_fee', 'fixed_fee', 'float'),
        ('billed_total', 'billed_total', 'float'),
        ('cost_basis', 'cost_basis', 'str'),
        ('location_type', 'location_type', 'str'),
        ('site_name', 'site_name', 'str'),
        ('charger_type', 'charger_type', 'str'),
        ('end_charge_percent', 'end_charge_percent', 'float'),
        ('electric_odometer', 'electric_odometer', 'int'),
        ('session_order', 'session_order', 'int'),
        ('history_complete', 'history_complete', 'bool'),
        ('reviewed_electric', '_reviewed_electric', 'bool'),
    ],
    'fuel': [
        ('liters', 'liters', 'float'),
        ('price_per_liter', 'price_per_liter', 'float'),
        ('total_price', 'total_price', 'float'),
        ('fuel_type', 'fuel_type', 'str'),
        ('station', 'station', 'str'),
        ('station_address', 'station_address', 'str'),
        ('full_tank', 'full_tank', 'bool'),
        ('trip_distance', 'trip_distance', 'int'),
    ],
    'service': [
        ('service_type', 'service_type', 'str'),
        ('provider', 'provider', 'str'),
        ('garage_name', 'garage_name', 'str'),
        ('labor_cost', 'labor_cost', 'float'),
        ('parts_cost', 'parts_cost', 'float'),
        ('next_due_date', 'next_due_date', 'date'),
        ('next_due_mileage', 'next_due_mileage', 'int'),
    ],
    'repair': [
        ('repair_type', 'repair_type', 'str'),
        ('provider', 'provider', 'str'),
        ('garage_name', 'garage_name', 'str'),
        ('labor_cost', 'labor_cost', 'float'),
        ('parts_cost', 'parts_cost', 'float'),
        ('severity', 'severity', 'str'),
    ],
    'tax': [
        ('tax_type', 'tax_type', 'str'),
        ('tax_year', 'tax_year', 'int'),
        ('status', 'status', 'str'),
        ('due_date', 'due_date', 'date'),
        ('paid_date', 'paid_date', 'date'),
        ('reference_number', 'reference_number', 'str'),
    ],
    'parking': [
        ('parking_type', 'parking_type', 'str'),
        ('location', 'location', 'str'),
        ('start_datetime', 'start_datetime', 'datetime'),
        ('end_datetime', 'end_datetime', 'datetime'),
        ('duration_minutes', 'duration_minutes', 'int'),
    ],
    'consumable': [
        ('consumable_type', 'consumable_type', 'str'),
        ('brand', 'brand', 'str'),
        ('quantity', 'quantity', 'int'),
        ('install_date', 'install_date', 'date'),
        ('install_odometer', 'install_odometer', 'int'),
        ('expected_lifespan_km', 'expected_lifespan_km', 'int'),
        ('expected_lifespan_months', 'expected_lifespan_months', 'int'),
        ('warranty_months', 'warranty_months', 'int'),
    ],
}


# The unit the row's distances are in. Charging has always carried it; the other types gained it with
# FIX-235, as their last column, so a reading cannot change meaning between two vehicles.
_DISTANCE_UNIT_COLUMN = ('distance_unit', '_distance_unit', 'str')
_DISTANCE_FIELDS = {'odometer', 'trip_distance', 'next_due_mileage', 'install_odometer', 'electric_odometer'}


def columns_for(entry_type):
    """Ordered column spec (header, attr, kind) for an entry type."""
    columns = _COMMON + _EXTRA.get(entry_type, [])
    return columns if _DISTANCE_UNIT_COLUMN in columns else columns + [_DISTANCE_UNIT_COLUMN]


# --------------------------------------------------------------------------
# Value formatting (export) and parsing (import)
# --------------------------------------------------------------------------

# Characters that trigger formula evaluation in spreadsheet apps (Excel/Sheets).
# Text cells beginning with one of these are CSV-injection vectors (CWE-1236).
_FORMULA_TRIGGERS = ('=', '+', '-', '@', '\t', '\r')


def _fmt(value, kind):
    if value is None:
        return ''
    if kind == 'bool':
        return 'true' if value else 'false'
    if kind in ('date', 'datetime'):
        return value.isoformat()
    s = str(value)
    # CSV-injection guard: neutralise formula-leading TEXT cells by prefixing an
    # apostrophe (Excel then treats the cell as literal text). Numeric/date kinds
    # are unaffected. _parse() strips this apostrophe back off on import so the
    # value round-trips unchanged.
    if kind == 'str' and s and s[0] in _FORMULA_TRIGGERS:
        s = "'" + s
    return s


# Accepted date input formats on import (export always writes ISO).
_DATE_FORMATS = ('%Y-%m-%d', '%d/%m/%Y', '%m/%d/%Y')


def _parse(value, kind):
    """Coerce a CSV cell to the column's python type. Empty -> None.
    Raises ValueError on malformed input (caught per-row by the importer)."""
    v = (value or '').strip()
    if v == '':
        return None
    if kind == 'int':
        return parse_optional_int(v)
    if kind == 'float':
        return parse_amount(v)
    if kind == 'bool':
        if v.lower() not in ('1', 'true', 'yes', 'y', 'on', '0', 'false', 'no', 'n', 'off'):
            raise ValueError('Invalid boolean')
        return v.lower() in ('1', 'true', 'yes', 'y', 'on')
    if kind == 'date':
        try:
            return date.fromisoformat(v)
        except ValueError:
            for fmt in _DATE_FORMATS:
                try:
                    return datetime.strptime(v, fmt).date()
                except ValueError:
                    continue
            raise ValueError(f'invalid date: {v!r}')
    if kind == 'datetime':
        try:
            return datetime.fromisoformat(v)
        except ValueError:
            return datetime.strptime(v, '%Y-%m-%d %H:%M:%S')
    # str: undo the export-side CSV-injection guard so values round-trip exactly.
    if v.startswith("'") and len(v) > 1 and v[1] in _FORMULA_TRIGGERS:
        v = v[1:]
    return v


# --------------------------------------------------------------------------
# Export
# --------------------------------------------------------------------------

def export_entries_csv(user, entry_type, vehicle_id=None):
    """Return CSV text for *entry_type*, optionally scoped to one vehicle.

    Always filtered to the authenticated user's own data.
    """
    if entry_type not in TYPE_MODELS:
        raise ValueError(f'unknown entry type: {entry_type}')
    model = TYPE_MODELS[entry_type]
    cols = columns_for(entry_type)

    query = model.query.filter_by(user_id=user.id)
    if vehicle_id is not None:
        query = query.filter_by(vehicle_id=vehicle_id)
    query = query.order_by(model.date.asc(), model.id.asc())

    out = io.StringIO()
    writer = csv.writer(out)
    from app.services.import_identity import native_namespace
    writer.writerow(['source_namespace', 'source_id'] + [header for header, _, _ in cols])
    namespace = native_namespace(user)
    # Every row says which unit its distances are in: the unit of its own vehicle.
    query = (query.join(Vehicle, Vehicle.id == model.vehicle_id).filter(Vehicle.user_id == user.id)
             .add_columns(Vehicle.distance_unit))
    if entry_type == 'charging':
        query = query.outerjoin(ElectricReview, ElectricReview.entry_id == model.id).add_columns(ElectricReview.entry_id)
    for entry, unit, *review in query.yield_per(256):
        context = {'_distance_unit': unit, '_reviewed_electric': bool(review) and review[0] is not None}
        writer.writerow([namespace, entry.id] + [
            _fmt(context[attr] if attr in context else getattr(entry, attr, None), kind)
            for _, attr, kind in cols])
    return out.getvalue()


# --------------------------------------------------------------------------
# Import
# --------------------------------------------------------------------------

# Audit N-12: one import reads at most MAX_IMPORT_ROWS rows and reports the first ERROR_SAMPLE_LIMIT it rejected.
MAX_IMPORT_ROWS = 10_000
ERROR_SAMPLE_LIMIT = 50
_TOO_MANY_ROWS = f'CSV has more than {MAX_IMPORT_ROWS:,} rows. Split the file and import each part.'


class _RowIssues:
    """Count every issue, retaining only the bounded sample shown in the report."""

    def __init__(self):
        self.count = 0
        self.samples = []

    def add(self, issue):
        self.count += 1
        if len(self.samples) < ERROR_SAMPLE_LIMIT:
            self.samples.append(issue)


_UNREADABLE_LINE = 'CSV line {line} cannot be read: {reason}'


def _refusal_of(reader, csv_error):
    """What the user is told when the csv module refuses a line, a field over its size limit for one.

    The line is the inner reader's: DictReader moves its own line_num on only once a row is read."""
    return ValueError(_UNREADABLE_LINE.format(line=reader.reader.line_num, reason=csv_error))


_CURRENCY_COLUMN = 'currency'


def _is_pending_electric_fuel(entry_type, entry):
    return entry_type == 'fuel' and entry.pending_electric


_REPEATED_COLUMNS = 'Column appears more than once: {columns}. Keep one column per field; nothing was imported.'
_SURPLUS_CELLS = ('This row has more values than the header has columns. Put a value that contains a comma '
                  'in quotes and use a decimal point in amounts.')


def _header_of(reader):
    try:
        return reader.fieldnames
    except csv.Error as csv_error:
        raise _refusal_of(reader, csv_error) from csv_error


def _rows_of(reader):
    try:
        yield from reader
    except csv.Error as csv_error:
        raise _refusal_of(reader, csv_error) from csv_error


_ENERGY_FIELDS = {'energy_kwh', 'kwh', 'energy_basis', 'measurement_point', 'tariff_per_kwh',
                  'electric_odometer', 'end_charge_percent', 'billed_total'}
_FUEL_FIELDS = {'liters', 'litres', 'gallons', 'price_per_liter', 'total_price', 'full_tank', 'fuel_type'}
_UNIT_FIELDS = {'unit', 'energy_unit', 'volume_unit'}


def _check_units(row, charging):
    """An ignored extra column must never turn an energy purchase into fuel or vice versa."""
    fields = {name.strip().lower() for name, value in row.items() if name and value and value.strip()}
    units = {value.strip().lower() for name, value in row.items()
             if name and name.strip().lower() in _UNIT_FIELDS and value and value.strip()}
    if not charging:
        if fields & _ENERGY_FIELDS or 'kwh' in units:
            raise InvalidFieldError('csv.reviewCharging',
                                    'Use a separate Charging CSV with energy_kwh. Never put kWh in litres.',
                                    'energy_kwh')
        return
    if fields & (_FUEL_FIELDS | {'kwh', 'energy', 'volume'}) or units - {'kwh'}:
        raise InvalidFieldError('csv.reviewCharging',
                                'Use energy_kwh for charging. Import liquid fuel separately after checking the units.',
                                'energy_kwh')


def _check_distance_unit(stated_unit, vehicle):
    """A row that says which unit its distances are in must agree with the vehicle it goes to."""
    if not stated_unit:
        return  # An older file: read in the vehicle's unit, and the preview says so.
    if distance_unit(stated_unit) is None or distance_unit(stated_unit) != distance_unit(vehicle.distance_unit):
        raise InvalidFieldError(
            'csv.distanceUnitMismatch',
            f"This row's distances are in {stated_unit}; the vehicle uses {vehicle.distance_unit}. "
            'Convert the readings, or import into a vehicle that uses that unit.', 'distance_unit')


def _charge(values, vehicle, reviewed):
    """Require explicit evidence and derive the amount from the same inputs as a form save."""
    unit = values.pop('_distance_unit', None)
    if values.pop('_reviewed_electric', False) or values.get('location_type') == 'unknown':
        if not reviewed:
            raise InvalidFieldError('csv.restoreReviewedCharging',
                                    'Restore reviewed charging records from a personal JSON or ZIP backup '
                                    'to preserve the original purchase and its review.', 'location_type')
    if vehicle.archived:
        raise ValueError('Restore the archived vehicle before importing charging sessions.')
    if not values.get('location_type') or (not reviewed and not values.get('currency')):
        raise InvalidFieldError('csv.reviewCharging', 'Specify currency and location_type (home or public).',
                                'location_type' if not values.get('location_type') else 'currency')
    if values.get('odometer') is not None or values.get('electric_odometer') is not None:
        if not distance_unit(unit) or distance_unit(unit) != distance_unit(vehicle.distance_unit):
            raise InvalidFieldError('csv.reviewCharging',
                                    'Specify distance_unit and match both odometers to the vehicle unit.',
                                    'distance_unit')
    if values.get('electric_odometer') is not None and vehicle.fuel_type != 'plugin_hybrid':
        raise InvalidFieldError('csv.reviewCharging', 'Only plug-in hybrids can record an electric odometer.',
                                'electric_odometer')
    if values.get('energy_kwh') is None and values.get('billed_total') is None:
        raise InvalidFieldError('csv.reviewCharging', 'Enter energy_kwh or a final billed_total including fees.',
                                'energy_kwh')
    if values.get('energy_kwh') is not None and values.get('energy_basis') not in ('metered', 'estimated'):
        raise InvalidFieldError('csv.reviewCharging', 'Set energy_basis to metered or estimated for energy_kwh.',
                                'energy_basis')
    for field, default in (('energy_basis', 'unknown'), ('measurement_point', 'unknown'),
                           ('charger_type', 'unknown'), ('fixed_fee', Decimal('0.00')),
                           ('energy_kwh', None), ('tariff_per_kwh', None), ('billed_total', None),
                           ('electric_odometer', None), ('odometer', None)):
        values.setdefault(field, default)
    basis, total = session_cost(energy_kwh=values['energy_kwh'], tariff_per_kwh=values['tariff_per_kwh'],
                                fixed_fee=values['fixed_fee'], billed_total=values['billed_total'])
    if values.setdefault('amount', total) != total or values.setdefault('cost_basis', basis) != basis:
        raise InvalidFieldError('csv.reviewCharging',
                                'Check amount and cost_basis against billed_total or kWh × tariff plus fixed_fee.',
                                'amount')
    validate_session(values, historical=reviewed)


def import_entries_csv(user, entry_type, csv_text, merge_mode='merge', *, source_label=None,
                       preview=False, conflict_policy='reject', preview_token=None):
    """Create entries from CSV text. Returns a summary dict:
        {created, skipped, error_count, errors:[{row, error}], total}

    - vehicle_id is required per row and must belong to *user*.
    - 'merge' (default) skips proven source replays; 'replace' is
      treated like merge here (we never delete on CSV import — non-destructive).
    """
    if entry_type not in TYPE_MODELS:
        raise ValueError(f'unknown entry type: {entry_type}')
    model = TYPE_MODELS[entry_type]
    header_to_spec = {h: (attr, kind) for h, attr, kind in columns_for(entry_type)}

    from app.services.backup_schema import PreparedBackup
    from app.services.import_identity import ImportPlan, digest, namespace_for, lock_imports, native_namespace
    if merge_mode not in ('merge', 'replace'):
        raise ValueError('Unsupported merge mode.')
    file_key = digest(csv_text)
    namespace = namespace_for('csv:' + entry_type, source_label, file_key)
    kind = entry_type + '_entries' if entry_type != 'consumable' else 'consumable_entries'
    rows, source_keys = [], {}
    reader = csv.DictReader(io.StringIO(csv_text))
    header = _header_of(reader)
    charging = entry_type == 'charging'
    repeated = sorted({name for name in header or [] if header.count(name) > 1})
    if repeated:
        # The reader keeps the last cell of a repeated column, so which amount was meant cannot be told.
        raise ValueError(_REPEATED_COLUMNS.format(columns=', '.join(repeated)))
    if charging and header:
        # Never silently drop a renamed price or fee when a spreadsheet
        # changes capitalization or adds spaces around a column name.
        header = [h.strip().lower() for h in header]
        if len(set(header)) != len(header):
            raise ValueError('Duplicate charging columns. Keep one column per field and review the units.')
        reader.fieldnames = header
    if not header or 'vehicle_id' not in header or 'date' not in header:
        raise ValueError("CSV must include at least 'vehicle_id' and 'date' columns")
    # A file with a currency column says which currency each amount is in, also when it says "none":
    # the export writes an unknown currency as an empty cell. A file without the column says nothing.
    states_currency = _CURRENCY_COLUMN in header
    if charging and not preview:
        lock_imports(user.id)
    # Keep vehicle ownership, units and archive state stable through charging writes.
    vehicles = Vehicle.query.filter_by(user_id=user.id)
    if charging and not preview:
        vehicles = vehicles.order_by(Vehicle.id).populate_existing().with_for_update(key_share=True)
    owned = {v.id: v for v in vehicles}
    if charging:
        native = native_namespace(user)
        # A charge originating in an electric review can replay on its original
        # account. A CSV alone cannot establish or transport that review.
        reviewed = {str(item.id) for item in db.session.query(ChargingEntry.id).join(
            ElectricReview, ElectricReview.entry_id == ChargingEntry.id).filter(ChargingEntry.user_id == user.id)}
    rejected = _RowIssues()
    gaps = set()
    total = 0
    # Vehicles whose unit gives this file's distances their meaning, and the units assumed for rows that state none.
    distance_vehicles, unstated_units = set(), set()

    # enumerate from 2: row 1 is the header line (for human-friendly error rows)
    for line_no, row in enumerate(_rows_of(reader), start=2):
        total += 1
        if total > MAX_IMPORT_ROWS:
            raise ValueError(_TOO_MANY_ROWS)
        vehicle_id = None
        try:
            vid_raw = (row.get('vehicle_id') or '').strip()
            if not vid_raw:
                rejected.add({'row': line_no, 'error': 'missing vehicle_id'})
                continue
            vehicle_id = validate_field(model, 'vehicle_id', vid_raw)
            if vehicle_id not in owned:
                rejected.add({'row': line_no, 'error': f'unknown or unauthorized vehicle_id {vehicle_id}'})
                continue

            if charging and (None in row or None in row.values()):
                raise ValueError('Check the charging column count and use a decimal point for prices and kWh.')
            if None in row:
                # Cells beyond the header: "29,95" without quotes is two cells, and the first would be the amount.
                raise ValueError(_SURPLUS_CELLS)
            _check_units(row, charging)
            kwargs = {}
            empty_fields = []
            for header, raw in row.items():
                spec = header_to_spec.get(header)
                if not spec:
                    continue  # ignore unknown / extra columns
                attr, field_kind = spec
                if attr == 'vehicle_id':
                    continue  # handled explicitly above
                try:
                    parsed = _parse(raw, field_kind)
                    if parsed is None:
                        empty_fields.append(attr)
                    else:
                        if attr == 'fuel_type' and is_pending_electric(parsed):
                            parsed = 'electric'
                        exact = charging and (field_kind == 'float' or attr == 'location_type')
                        kwargs[attr] = validate_field(model, attr, parsed, exact=exact)
                except InvalidFieldError as exc:
                    exc.field = attr
                    raise

            if not kwargs.get('date'):
                raise ValueError('missing or invalid date')

            source_id = (row.get('source_id') or '').strip()
            source_namespace = (row.get('source_namespace') or '').strip() or namespace
            if len(source_id) > 160 or len(source_namespace) > 160:
                raise ValueError('Source identity is too long.')
            if charging:
                _charge(kwargs, owned[vehicle_id], source_namespace == native and source_id in reviewed)
                empty_fields = [key for key in empty_fields if key not in kwargs and not key.startswith('_')]
            else:
                stated_unit = kwargs.pop(_DISTANCE_UNIT_COLUMN[1], None)
                empty_fields = [key for key in empty_fields if not key.startswith('_')]
                if _DISTANCE_FIELDS & kwargs.keys():
                    _check_distance_unit(stated_unit, owned[vehicle_id])
                    distance_vehicles.add(vehicle_id)
                    if not stated_unit:
                        unstated_units.add(distance_unit(owned[vehicle_id].distance_unit))
            source_keys[(kind, line_no)] = ((source_namespace, source_id) if source_id else
                                          ('csv:' + entry_type + ':file:' + file_key, str(line_no)))
            rows.append(dict(id=line_no, vehicle_id=vehicle_id, _empty_fields=empty_fields, **kwargs))
        except Exception as ex:  # noqa: BLE001 — per-row isolation
            if charging and vehicle_id in owned:
                gaps.add(vehicle_id)
            issue = {'row': line_no, 'error': str(ex)[:200]}
            if isinstance(ex, InvalidFieldError):
                issue.update(field=ex.field, message_key=ex.message_key)
                if charging and ex.message_key == 'validation.invalidValue':
                    issue.update(message_key='csv.reviewCharging',
                                 error=f'Check {ex.field} against the exported charging CSV and the original bill.')
            rejected.add(issue)

    prepared = PreparedBackup('csv', {kind: rows}, {}, [], False, namespace=namespace,
                              batch_key=digest({'format': kind, 'file': file_key, 'namespace': namespace}),
                              import_format='csv', source_keys=source_keys)
    if not charging and not preview:
        lock_imports(user.id)
    plan = ImportPlan(user, prepared)
    reviews = _RowIssues()
    if charging:
        gaps.update(item['row']['vehicle_id'] for item in plan.actions.values() if item['action'] == 'conflict')
    for item in plan.actions.values():
        row = item['row']
        if item['action'] != 'create':
            continue
        if entry_type == 'fuel' and is_pending_electric(row.get('fuel_type')):
            reviews.add(dict(row=row['id'], field='fuel_type', message_key='csv.reviewElectric',
                             error='Check the receipt in Expenses → Review electric fuel records before using '
                                   'this quantity as kWh or litres.'))
        if row['vehicle_id'] in gaps and row.get('history_complete'):
            reviews.add(dict(row=row['id'], field='history_complete', message_key='csv.reviewCoverage',
                             error='Some charges were skipped. Reconfirm coverage on this session after review.'))
    feedback = dict(error_count=rejected.count, errors=rejected.samples,
                    review_count=reviews.count, reviews=reviews.samples)
    plan.preview.update(feedback)
    if unstated_units - {None}:
        plan.preview['distance_units_assumed'] = sorted(unstated_units - {None})
    # A review covers the unit the distances were read in. Changing a vehicle's unit ends it.
    plan.preview['preview_token'] = digest({
        'plan': plan.preview['preview_token'],
        'distance_units': {str(vehicle_id): distance_unit(owned[vehicle_id].distance_unit)
                           for vehicle_id in sorted(distance_vehicles)}})
    if preview:
        return {'preview': plan.preview}
    plan.validate_apply(conflict_policy, preview_token)
    plan.begin(conflict_policy)
    created = skipped = kept = 0
    affected_vehicles = set()
    for row in rows:
        key = (kind, row['id'])
        decision = plan.actions[key]
        entry = decision['target']
        if decision['action'] == 'create':
            entry = model(user_id=user.id, **{key: value for key, value in row.items() if key != 'id' and not key.startswith('_')})
            if charging:
                vehicle = owned[entry.vehicle_id]
                if entry.vehicle_id in gaps and entry.history_complete:
                    # Preserve the source in the plan, without certifying a partial import.
                    entry.history_complete = None
                if entry.odometer is not None and entry.odometer > (vehicle.current_mileage or 0):
                    vehicle.current_mileage = entry.odometer
                vehicle.health_score = vehicle.health_computed_at = vehicle.cost_per_km = None
            elif not row.get(_CURRENCY_COLUMN) and (states_currency or _is_pending_electric_fuel(entry_type, entry)):
                # An amount recorded without a currency stays without one (FIX-234): the model's default
                # would file it under the owner's current currency and move it into the known totals.
                # Unverified electric purchases may have no source currency either, with or without the column.
                entry.currency = null()
            db.session.add(entry)
            db.session.flush()
            affected_vehicles.add(entry.vehicle_id)
            created += 1
        elif decision['action'] == 'exact_repeat':
            skipped += 1
        else:
            kept += 1
        plan.remember(key, entry)
    if entry_type == 'fuel':
        from app.services.fuel_efficiency import recalculate_efficiencies
        for vehicle_id in affected_vehicles:
            recalculate_efficiencies(vehicle_id, user.id)
    db.session.commit()
    return {**plan.result(), 'created': created, 'new_records': created, 'skipped': skipped,
            'skipped_conflicts': kept, **feedback, 'total': total}
