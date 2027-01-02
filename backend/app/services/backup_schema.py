"""Versioned, allowlisted portable-user backup contract (GC-001).

Never use UI ``to_dict`` methods here. IDs are archive-local relationship keys,
not identities to reuse in the destination database. Account authentication,
consent, integration credentials, delivery logs and server configuration are
intentionally outside this portable format; see docs/USER_BACKUPS.md.
"""
from copy import deepcopy
from dataclasses import dataclass, field
from datetime import date, datetime, timezone
from decimal import Decimal, InvalidOperation
import math
import os
from uuid import UUID

from sqlalchemy import Boolean, Date, DateTime, Float, Integer, JSON, Numeric, String, inspect, null
from sqlalchemy.orm.attributes import flag_modified

from app import db
from app.models import (Entry, ElectricReview, Vehicle, InspectionResult, FuelEntry, ServiceEntry, RepairEntry, TaxEntry,
                        ParkingEntry, ConsumableEntry, ChargingEntry, InsurancePolicy, Reminder,
                        Todo, Attachment, DueDismissal, User, TireSet, Tire, FitmentEvent, TreadReading, Appointment, AppointmentTask, AppointmentExpense, StatementBatch, StatementTransaction, StatementMatch)
from app.services import charging_defaults, dashboard_layout
from app.utils.timeutils import utc_today
from app.utils.units import distance_unit

USER_BACKUP_VERSION = '4.16'
# Oldest first. A feature is read from every version listed from its first one on.
STRICT_VERSIONS = ('4.0', '4.1', '4.2', '4.3', '4.4', '4.5', '4.6', '4.7', '4.8', '4.9', '4.10', '4.11',
                   '4.12', '4.13', '4.14', '4.15', USER_BACKUP_VERSION)
STATEMENT_COLLECTIONS = ('statement_batches', 'statement_transactions', 'statement_matches')
APPOINTMENT_COLLECTIONS = ('appointments', 'appointment_tasks', 'appointment_expenses')
TIRE_COLLECTIONS = ('tire_sets', 'tires', 'tire_fitments', 'tread_readings')
LEGACY_VERSIONS = {'1.0', '2.0'}
SOURCE_METADATA_SINCE = '4.2'
TIRES_SINCE = '4.5'
APPOINTMENTS_SINCE = '4.6'
STATEMENTS_SINCE = '4.7'
MAINTENANCE_REMINDERS_SINCE = '4.9'
INSPECTIONS_SINCE = '4.10'
INSPECTION_TASKS_SINCE = '4.11'
TASK_OPTIONS_SINCE = '4.12'
CHARGING_SINCE = '4.13'
ELECTRIC_REVIEWS_SINCE = '4.14'
ELECTRIC_ODOMETER_SINCE = '4.15'
TASK_DOCUMENTS_SINCE = '4.16'
TASK_DOCUMENT_LINKS = {'reminder_id': 'reminders', 'todo_id': 'todos'}
MAINTENANCE_FIELDS = ('maintenance_component', 'maintenance_service_id', 'maintenance_basis')
# Data that versions before 4.8 carried and no release reads any more. It is dropped on import.
RETIRED_COLLECTION = 'predictions'
RETIRED_DUE_KIND = 'prediction'
RETIRED_TASK_LINK = 'prediction_id'
RETIRED_PREFERENCE = 'email_smart_alerts'
RETIRED_VEHICLE_FIELDS = ('prediction_accuracy_score', 'last_prediction_at')
RETIRED_FUEL_FIELD = 'ocr_populated'
ENTRY_COLLECTIONS = ('fuel_entries', 'service_entries', 'repair_entries',
                     'tax_entries', 'parking_entries', 'consumable_entries', 'charging_entries')

# Explicit inventory. The regression test requires a decision for each mapped
# column, so adding a model field cannot silently make backups incomplete.
MODELS = {
    'vehicles': Vehicle,
    'fuel_entries': FuelEntry,
    'service_entries': ServiceEntry,
    'repair_entries': RepairEntry,
    'tax_entries': TaxEntry,
    'parking_entries': ParkingEntry,
    'consumable_entries': ConsumableEntry,
    'charging_entries': ChargingEntry,
    'insurance_policies': InsurancePolicy,
    'reminders': Reminder,
    'inspection_results': InspectionResult,
    'todos': Todo,
    'attachments': Attachment,
    'tire_sets': TireSet, 'tires': Tire, 'tire_fitments': FitmentEvent, 'tread_readings': TreadReading,
    'appointments': Appointment, 'appointment_tasks': AppointmentTask, 'appointment_expenses': AppointmentExpense,
    'statement_batches': StatementBatch, 'statement_transactions': StatementTransaction, 'statement_matches': StatementMatch,
    'due_dismissals': DueDismissal,
}

FIELDS = {
    'inspection_results': tuple('id vehicle_id checklist_id season_year occurrence item_id custom_label status note created_at updated_at reset_at todo_id task_linked_at'.split()),
    'statement_batches': tuple('id name source_key selection_hash status created_at updated_at'.split()),
    'statement_transactions': tuple('id batch_id row_number fingerprint date amount currency vendor exclusion_reason created_at'.split()),
    'statement_matches': tuple('id transaction_id entry_id amount entry_signature created_at'.split()),
    'appointments': tuple('id vehicle_id title shop_name shop_contact notes status time_zone start_at end_at confirmed_at dropoff_at pickup_at prepare_minutes notify_push notify_email preparation_reminder_id created_at updated_at'.split()),
    'appointment_tasks': tuple('id vehicle_id appointment_id title done reminder_id todo_id service_id source_signature created_at'.split()),
    'appointment_expenses': tuple('id vehicle_id appointment_id entry_id created_at'.split()),
    'tire_sets': tuple('id vehicle_id name season storage_location purchase_entry_id rotation_interval tread_unit tread_threshold created_at updated_at'.split()),
    'tires': tuple('id vehicle_id tire_set_id identifier created_at'.split()),
    'tire_fitments': tuple('id vehicle_id tire_set_id kind date odometer positions created_at'.split()),
    'tread_readings': tuple('id vehicle_id tire_set_id tire_id date depth unit created_at'.split()),
    'vehicles': tuple('''
        id name make model year vin license_plate
        fuel_type tank_capacity engine_cc transmission drivetrain color vehicle_weight_kg
        vehicle_height_cm vehicle_length_cm vehicle_width_cm current_mileage distance_unit purchase_date purchase_price purchase_currency
        monthly_budget avg_trip_distance city_driving_percentage highway_driving_percentage cost_per_km avg_fuel_efficiency maintenance_score
        health_score health_computed_at maintenance_intervals archived archived_at
        display_order created_at updated_at
    '''.split()),
    'fuel_entries': tuple('''
        id title description amount currency odometer date
        notes vehicle_id created_at updated_at liters price_per_liter total_price
        fuel_type station station_address full_tank fuel_efficiency trip_distance
    '''.split()),
    'service_entries': tuple('''
        id title description amount currency odometer date
        notes vehicle_id created_at updated_at service_type service_types provider
        garage_name garage_address garage_phone postcode work_order_number labor_hours labor_cost
        parts_cost parts_used warranty_months warranty_km warranty_notes warranty_expires warranty_notified
        next_due_date next_due_mileage
    '''.split()),
    'repair_entries': tuple('''
        id title description amount currency odometer date
        notes vehicle_id created_at updated_at repair_type repair_types diagnosis
        symptoms root_cause provider garage_name garage_address labor_hours labor_cost
        parts_cost parts_replaced warranty_months warranty_km warranty_notes under_warranty warranty_notified
        severity
    '''.split()),
    'tax_entries': tuple('''
        id title description amount currency odometer date
        notes vehicle_id created_at updated_at tax_type tax_year tax_period
        tax_rate insurance_policy_id status due_date paid_date filing_date reference_number
        recurring recurrence_type next_due_date reminder_days
    '''.split()),
    'parking_entries': tuple('''
        id title description amount currency odometer date
        notes vehicle_id created_at updated_at parking_type location location_address
        start_datetime end_datetime duration_minutes recurring recurrence_type next_due_date reminder_days
        permit_number permit_expires fine_reason fine_status
    '''.split()),
    'consumable_entries': tuple('''
        id title description amount currency odometer date
        notes vehicle_id created_at updated_at consumable_type brand quantity
        install_date install_odometer expected_lifespan_km expected_lifespan_months warranty_months replace_notified warranty_notified
    '''.split()),
    'charging_entries': tuple('''
        id title description amount currency odometer date notes vehicle_id created_at updated_at
        energy_kwh tariff_per_kwh fixed_fee billed_total cost_basis energy_basis measurement_point
        location_type site_name charger_type end_charge_percent electric_odometer session_order history_complete
    '''.split()),
    'insurance_policies': tuple('''
        id vehicle_id policy_number provider policy_type coverage_amount deductible
        coverage_details premium payment_frequency currency start_date end_date agent_name
        agent_phone agent_email claims_phone document_attachment_id status auto_renew renewed_from_id
        notes created_at updated_at
    '''.split()),
    'reminders': tuple('''
        id title description due_date due_mileage reminder_type priority
        recurring frequency frequency_value recurrence_end repeat_mileage recurrence_anchor_date notification_state completed completed_at dismissed
        dismissed_at snoozed_until calendar_sync title_translations description_translations notify_days_before notify_email
        notify_push last_notified_at vehicle_id source_service_id completed_from_id mileage_notified created_at updated_at
        maintenance_component maintenance_service_id maintenance_basis
    '''.split()),
    'todos': tuple('''
        id title description due_date priority recurring frequency
        frequency_value completed completed_at completed_from_id vehicle_id created_at updated_at
        estimate_amount estimate_currency reminder_enabled notification_state
    '''.split()),
    'attachments': tuple('''
        id filename original_filename file_type file_size description category
        tags ocr_text ocr_processed vin_extracted expires_at expiry_notified entry_id
        reminder_id todo_id vehicle_id created_at updated_at
    '''.split()),
    'due_dismissals': tuple('''
        id kind ref_id due_date created_at
    '''.split()),
}

EXCLUDED_COLUMNS = {
    'inspection_results': ('user_id', 'revision'),
    'statement_batches': ('user_id', 'revision'), 'statement_transactions': ('user_id',), 'statement_matches': ('user_id',),
    'appointments': ('user_id', 'revision'), 'appointment_tasks': ('user_id',), 'appointment_expenses': ('user_id',),
    'tire_sets': ('user_id', 'revision'),
    'tires': ('user_id',), 'tire_fitments': ('user_id',), 'tread_readings': ('user_id',),
    'vehicles': ('photo', 'user_id'),
    'fuel_entries': ('receipt_image', 'type', 'user_id'),
    'service_entries': ('type', 'user_id'),
    'repair_entries': ('type', 'user_id'),
    'tax_entries': ('type', 'user_id'),
    'parking_entries': ('type', 'user_id'),
    'consumable_entries': ('type', 'user_id'),
    'charging_entries': ('type', 'user_id'),
    'insurance_policies': ('user_id',),
    'reminders': ('calendar_service', 'external_calendar_id', 'external_checksum', 'external_etag', 'last_synced_at', 'local_version_data', 'remote_version_data', 'sync_conflict', 'user_id'),
    'todos': ('user_id',),
    'attachments': ('filepath', 'user_id', 'ocr_state', 'ocr_attempts', 'ocr_generation',
                    'ocr_owner', 'ocr_lease_until', 'ocr_next_attempt_at', 'ocr_error'),
    'due_dismissals': ('user_id',),
}

# Revisions identify a local record incarnation, not portable business data.
for _kind in ('vehicles', *ENTRY_COLLECTIONS, 'insurance_policies', 'reminders', 'todos', 'attachments'):
    EXCLUDED_COLUMNS[_kind] += ('revision',)

PREFERENCE_FIELDS = tuple('''
    language timezone theme currency distance_unit volume_unit date_format country_preference
    notifications_enabled email_insurance_alerts email_tax_alerts email_service_alerts
    email_reminder_alerts login_alerts_enabled daily_alerts_enabled
    weekly_report_enabled monthly_report_enabled alert_days_before
    location_lat location_lon location_name location_auto_detect
'''.split())
# Do not copy arbitrary preferences: avatar URLs, calendar credentials and future
# integration settings must not cross account boundaries through an open dict.
PREFERENCE_JSON_KEYS = ('seasonal_checklists', 'checklist_settings', 'dashboard_layout', charging_defaults.PREFERENCE)

# Account identity/security/operational columns are intentionally not portable.
# Keep this explicit so future profile/preferences additions require a decision.
ACCOUNT_EXCLUDED_COLUMNS = tuple('alerts_paused export_namespace id username email password_hash first_name last_name avatar two_factor_secret two_factor_enabled two_factor_backup_codes two_factor_last_step email_otp_secret email_verified email_verification_token email_verification_expires password_reset_token password_reset_expires last_password_change is_active is_admin is_dummy must_change_password vehicle_limit max_sessions api_key api_key_hash api_key_prefix notification_email notification_email_hash notification_email_verified notification_email_token notification_email_token_exp notification_email_consented_at notification_email_consent_ip notification_email_bounce_count unsubscribe_token last_weekly_report last_monthly_report calendar_enabled calendar_provider calendar_url calendar_username calendar_password calendar_id calendar_last_sync calendar_feed_secret failed_login_attempts locked_until created_at updated_at last_login'.split())
EXCLUDED_MODELS = {
    'User': 'Only allowlisted preferences are portable; identity/security remain local.',
    'Entry': 'Base table covered by the supported concrete expense types.',
    'ElectricReview': 'Original evidence and review events travel inside their owning expense. Revisions are local.',
    'Backup': 'Local archive catalog and paths.',
    'BackupSchedule': 'Deployment scheduling and external credentials.',
    'PushSubscription': 'Device-bound subscription credentials.',
    'NotificationLog': 'Operational delivery history, subscription IDs and transport payloads.',
    'ActivityLog': 'Security audit history belonging to this account/installation.',
    'EmailConsentLog': 'Consent evidence must not transfer to another account.',
    'UserSession': 'Authentication state.',
    'Passkey': 'Device- and hostname-bound credentials; the private half never leaves the authenticator, so a restored public key authenticates nothing.',
    'ReportShare': 'Public capabilities must not be reactivated by personal restore.',
    'BlockedIP': 'Installation security policy.',
    'BlockedDevice': 'Installation security policy.',
    'AppSetting': 'Server configuration and secrets.',
    'FuelPriceHistory': 'Shared provider data, not account-owned records.',
    'DeletionTask': 'Committed installation cleanup work; never replay deletion in another account.',
    'ImportBatch': 'Import decisions are portable through the source_metadata inventory, not replayed as operations.',
    'ImportIdentity': 'Active source identities are exported through source_metadata with remapped targets.',
    'MutationOperation': 'Installation/account-bound request receipts; never import or reassign request identities.',
    'CalendarOutbox': 'Installation/account/calendar-bound delivery state and tombstones; never replay against another account.',
    'JobRun': 'Installation-owned scheduler occurrence cursor and execution fence.',
    'ScheduledEffect': 'Account/installation-owned scheduled delivery state; not portable vehicle data.',
    'OcrSlot': 'Installation-owned OCR admission and execution slots; never import active claims.',
}

DUE_TARGETS = {
    'tire_rotation': 'tire_sets', 'tire_tread': 'tire_sets',
    'reminder': 'reminders', 'todo': 'todos', 'service': 'service_entries',
    'tax': 'tax_entries', 'insurance': 'insurance_policies', 'document': 'attachments',
    'parking': 'parking_entries', 'fine': 'parking_entries',
    'consumable': 'consumable_entries',
}
LINKS = {
    'statement_transactions': {'batch_id': 'statement_batches'},
    'statement_matches': {'transaction_id': 'statement_transactions', 'entry_id': 'entries'},
    'appointments': {'preparation_reminder_id': 'reminders'},
    'appointment_tasks': {'appointment_id': 'appointments', 'reminder_id': 'reminders', 'todo_id': 'todos', 'service_id': 'service_entries'},
    'appointment_expenses': {'appointment_id': 'appointments', 'entry_id': 'entries'},
    'tire_sets': {'purchase_entry_id': 'entries'},
    'tires': {'tire_set_id': 'tire_sets'},
    'tire_fitments': {'tire_set_id': 'tire_sets'},
    'tread_readings': {'tire_set_id': 'tire_sets', 'tire_id': 'tires'},
    'tax_entries': {'insurance_policy_id': 'insurance_policies'},
    'insurance_policies': {'renewed_from_id': 'insurance_policies',
                           'document_attachment_id': 'attachments'},
    'reminders': {'source_service_id': 'service_entries', 'maintenance_service_id': 'service_entries',
                  'completed_from_id': 'reminders'},
    'todos': {'completed_from_id': 'todos'},
    'inspection_results': {'todo_id': 'todos'},
    'attachments': {'entry_id': 'entries', **TASK_DOCUMENT_LINKS},
}
for _kind in MODELS:
    if 'vehicle_id' in FIELDS[_kind]:
        LINKS.setdefault(_kind, {})['vehicle_id'] = 'vehicles'


class BackupSchemaError(ValueError):
    """A safe field/path diagnostic, never an echo of untrusted field contents."""
    def __init__(self, message, path='backup'):
        self.issue = {'code': 'invalid_backup', 'path': path, 'message': message}
        super().__init__(message)


COMPETING_SOURCE_LINKS = 'competing_source_links'


def warning(code, path, message):
    return {'code': code, 'path': path, 'message': message}


def serialize_value(value):
    if isinstance(value, Decimal):
        return str(value)  # No binary-float round trip for money/quantities.
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    return deepcopy(value)


def serialize_record(kind, record):
    return {field: serialize_value(getattr(record, field)) for field in FIELDS[kind]}


def entry_count(export_data):
    """Use the same inventory for manual, downloaded and scheduled backups."""
    return sum(len(vehicle.get(kind, [])) for vehicle in export_data['vehicles'] for kind in ENTRY_COLLECTIONS)


def _portable_preferences(raw, vehicles, *, exporting=False):
    """Validate portable preferences before resolving the archive's vehicle references."""
    preferences = {key: deepcopy(raw[key]) for key in PREFERENCE_JSON_KEYS if key in raw}
    key = charging_defaults.PREFERENCE
    if key in preferences:
        try:
            preferences[key] = charging_defaults.validate_tariff(preferences[key])
        except ValueError:
            if not exporting:
                raise BackupSchemaError('Invalid home charging tariff.', f'user.preferences.preferences.{key}') from None
            # Keep the rest of the backup usable without guessing a damaged setting.
            del preferences[key]
    if 'dashboard_layout' in preferences:
        try:
            layout = dashboard_layout.validate_layout(preferences['dashboard_layout'])
        except ValueError:
            if exporting:
                # An unreadable local layout must not block a vehicle backup or
                # replace another account's layout with an invented default.
                del preferences['dashboard_layout']
                return preferences
            raise BackupSchemaError('Invalid dashboard layout.', 'user.preferences.preferences.dashboard_layout') from None
        favourite = layout['favourite_vehicle_id']
        if favourite is not None and not any(
                v['id'] == favourite and v.get('archived', False) is False for v in vehicles):
            layout['favourite_vehicle_id'] = None
        preferences['dashboard_layout'] = layout
    return preferences


def export_user_data(user, include_attachments=True):
    """Export stored values and portable preferences, including attachment metadata.

    ``include_attachments`` controls file bytes, not metadata. JSON/data-only
    restores retain documents/OCR/relationships but report unavailable file bytes.
    """
    from app.services.attachment_consistency import validate_database, AttachmentParentError
    try:
        validate_database(db.session.connection(), user_id=user.id)
    except AttachmentParentError as exc:
        raise BackupSchemaError(exc.error, 'attachments') from None
    collection_of_type = {MODELS[kind].__mapper_args__['polymorphic_identity']: kind for kind in ENTRY_COLLECTIONS}
    invalid = Entry.query.filter(Entry.user_id == user.id, db.or_(
        Entry.type.is_(None), Entry.type.notin_(list(collection_of_type)),
    )).with_entities(Entry.type).first()
    if invalid is not None:
        raise BackupSchemaError('Unsupported expense type in this account.', 'vehicles')
    # The subtype queries below join the detail table. An expense without its detail row would
    # drop out of the archive without a word, while the ledger still counts it.
    from app.services.expense_details import expenses_without_details
    incomplete = expenses_without_details(db.session.connection(), user.id)
    if incomplete:
        raise BackupSchemaError(
            f'{len(incomplete)} expense(s) are missing their details, so a backup would leave them out. '
            'No backup was made. Ask the administrator to run the record scan (validate-records), which lists them.',
            collection_of_type[incomplete[0][1]])
    records = {}
    for kind, model in MODELS.items():
        records[kind] = [serialize_record(kind, row) for row in
                         model.query.filter_by(user_id=user.id).order_by(model.id).all()]
    from app.services.electric_review_backup import export_reviews
    reviewed_entries = export_reviews(user.id, records)
    vehicles = records.pop('vehicles')
    for vehicle in vehicles:
        for kind in ENTRY_COLLECTIONS:
            vehicle[kind] = [row for row in records[kind] if row['vehicle_id'] == vehicle['id']]
    # Fail instead of silently losing a child that is not in its owner's garage.
    owned_ids = {v['id'] for v in vehicles}
    if any(row['vehicle_id'] not in owned_ids for row in records['inspection_results']):
        raise BackupSchemaError('Record has no vehicle in this account.', 'inspection_results')
    if records['inspection_results']:
        from app.services.inspection_backup import validate_task_links
        validate_task_links(records['inspection_results'], records['todos'])
    for kind in ENTRY_COLLECTIONS:
        if any(row['vehicle_id'] not in owned_ids for row in records.pop(kind)):
            raise BackupSchemaError('Record has no vehicle in this account.', kind)
    prefs = {key: serialize_value(getattr(user, key)) for key in PREFERENCE_FIELDS}
    prefs['preferences'] = _portable_preferences(user.preferences or {}, vehicles, exporting=True)
    competing_links = []
    source_metadata = export_source_metadata(user, reviewed_entries, competing_links)
    return {
        'version': USER_BACKUP_VERSION,
        'format': 'gearcargo-user',
        'source_namespace': 'gearcargo:' + user.export_namespace,
        'source_metadata': source_metadata,
        'exported_at': datetime.now(timezone.utc).isoformat(),
        'media_included': bool(include_attachments),
        'user': {'preferences': prefs},
        'vehicles': vehicles,
        **records,
        'media': [],  # ZIP writer adds explicit, hashed file references.
        'warnings': [warning(COMPETING_SOURCE_LINKS, 'source_metadata',
                             f'{len(competing_links)} link(s) from an earlier import name a record number that another '
                             'record of this account has. They are left out of this backup; both records are in it.')
                     ] if competing_links else [],
    }


def _parse_storage_field(model, field, value, path):
    column = inspect(model).columns[field]
    if value is None:
        if not column.nullable and not column.primary_key:
            raise BackupSchemaError('This field cannot be null.', path)
        return None
    typ = column.type
    try:
        if isinstance(typ, DateTime):
            parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
            return parsed.astimezone(timezone.utc).replace(tzinfo=None) if parsed.tzinfo else parsed
        if isinstance(typ, Date):
            return date.fromisoformat(value)
        if isinstance(typ, Boolean):
            if not isinstance(value, bool):
                raise ValueError()
        elif isinstance(typ, Integer):
            if isinstance(value, bool) or not isinstance(value, int) or not -(2**31) <= value < 2**31:
                raise ValueError()
        elif isinstance(typ, Float):
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
                raise ValueError()
        elif isinstance(typ, Numeric):
            if isinstance(value, bool):
                raise ValueError()
            number = Decimal(str(value))
            if not number.is_finite() or abs(number) >= Decimal(10) ** (typ.precision - typ.scale):
                raise ValueError()
            if number != number.quantize(Decimal(1).scaleb(-typ.scale)):
                raise ValueError()  # Do not silently round recovery data.
            return number
        elif isinstance(typ, JSON):
            # Deep-copy to keep normalization separate from the uploaded payload.
            import json
            json.dumps(value, allow_nan=False)
            return deepcopy(value)
        elif isinstance(typ, String):
            if not isinstance(value, str) or (typ.length and len(value) > typ.length):
                raise ValueError()
    except (ValueError, TypeError, AttributeError, InvalidOperation, OverflowError):
        raise BackupSchemaError('Invalid value for this field.', path) from None
    return value


def _parse_field(model, field, value, path, *, validate_domains=True):
    from app.services.domain_validation import models, validate_field
    from app.utils.entryparse import InvalidFieldError
    parsed = _parse_storage_field(model, field, value, path)
    if validate_domains and model in models():
        try:
            return validate_field(model, field, parsed, exact=True)
        except InvalidFieldError as exc:
            raise BackupSchemaError(exc.error, path) from None
    return parsed


def _list(value, path):
    if not isinstance(value, list) or not all(isinstance(row, dict) for row in value):
        raise BackupSchemaError('Expected a list of records.', path)
    return value


@dataclass
class PreparedBackup:
    version: str
    records: dict
    preferences: dict
    warnings: list
    media_included: bool
    namespace: str = ''
    batch_key: str = ''
    import_format: str = 'backup'
    source_keys: dict = field(default_factory=dict)
    origins: dict = field(default_factory=dict)


def _versions_since(first):
    return STRICT_VERSIONS[STRICT_VERSIONS.index(first):]


def _collections_absent_from(version):
    """{collection: the format that introduced it} for the collections a backup of this version cannot contain."""
    introduced = ((TIRE_COLLECTIONS, TIRES_SINCE), (APPOINTMENT_COLLECTIONS, APPOINTMENTS_SINCE),
                  (STATEMENT_COLLECTIONS, STATEMENTS_SINCE), (('inspection_results',), INSPECTIONS_SINCE))
    return {kind: first for collections, first in introduced if version not in _versions_since(first)
            for kind in collections}


def _dict_rows(value):
    return [row for row in value if isinstance(row, dict)] if isinstance(value, list) else []


def _without_retired_data(data):
    """A copy of an older backup without the data that releases stopped keeping."""
    data = deepcopy(data)
    data.pop(RETIRED_COLLECTION, None)
    for vehicle in _dict_rows(data.get('vehicles')):
        for name in RETIRED_VEHICLE_FIELDS:
            vehicle.pop(name, None)
        for entry in _dict_rows(vehicle.get('fuel_entries')):
            entry.pop(RETIRED_FUEL_FIELD, None)
    for task in _dict_rows(data.get('appointment_tasks')):
        # The signature vouched for the linked record; without the link the task stands alone.
        if task.pop(RETIRED_TASK_LINK, None) is not None:
            task['source_signature'] = None
    for collection, retired_kind in (('due_dismissals', RETIRED_DUE_KIND), ('source_metadata', RETIRED_COLLECTION)):
        if isinstance(data.get(collection), list):
            data[collection] = [row for row in data[collection]
                                if not (isinstance(row, dict) and row.get('kind') == retired_kind)]
    account = data.get('user')
    preferences = account.get('preferences') if isinstance(account, dict) else None
    if isinstance(preferences, dict):
        preferences.pop(RETIRED_PREFERENCE, None)
    return data


def _validate_task_options(row, path):
    if (row['estimate_amount'] is None) != (row['estimate_currency'] is None):
        raise BackupSchemaError('An estimate needs both an amount and currency.', path)
    if row['reminder_enabled'] and not row.get('due_date'):
        raise BackupSchemaError('A task reminder needs a due date.', path)
    state = row['notification_state']
    if state is None:
        return
    # Changing dates starts a new delivery cycle. An opt-out or completion
    # can retain a delivery record for the same date to prevent repeat alerts.
    from app.services.reminder_delivery import CHANNELS, task_occurrence_key
    error = BackupSchemaError('Invalid task reminder delivery record.', path + '.notification_state')
    if (not row.get('due_date') or not isinstance(state, dict)
            or set(state) != {'version', 'occurrence', 'channels'}
            or type(state['version']) is not int or state['version'] != 1
            or state['occurrence'] != task_occurrence_key(row['due_date'])
            or not isinstance(state['channels'], dict) or set(state['channels']) - set(CHANNELS)):
        raise error
    stamps = {'sending': 'lease_until', 'sent': 'sent_at', 'retry': 'next_attempt_at'}
    for outcome in state['channels'].values():
        if not isinstance(outcome, dict) or not isinstance(outcome.get('status'), str):
            raise error
        stamp = stamps.get(outcome['status'])
        fields = {'status', 'attempts', 'attempted_at', stamp}
        if outcome['status'] == 'sending':
            fields.add('claim')
        if (not stamp or set(outcome) != fields or type(outcome['attempts']) is not int
                or not 1 <= outcome['attempts'] <= 1_000_000):
            raise error
        try:
            if 'claim' in fields:
                UUID(outcome['claim'])
            for field in ('attempted_at', stamp):
                instant = datetime.fromisoformat(outcome[field])
                if instant.tzinfo or instant.isoformat() != outcome[field]:
                    raise ValueError()
        except (ValueError, TypeError, AttributeError):
            raise error from None


def _validate_maintenance_reminders(records):
    """Check selected occurrences before any archive-local IDs are remapped."""
    from app.services.maintenance import MAINTENANCE_INTERVALS
    from app.services.maintenance_reminders import calculate
    from app.utils.entryparse import InvalidFieldError

    units = {row['id']: distance_unit(row.get('distance_unit')) for row in records['vehicles']}
    services = {row['id']: row['vehicle_id'] for row in records['service_entries']}
    today = utc_today()
    for row in records['reminders']:
        path = f'reminders[id={row["id"]}]'
        component = row.get('maintenance_component')
        service = row.get('maintenance_service_id')
        basis = row.get('maintenance_basis')
        due = row.get('due_date'), row.get('due_mileage')
        if component is None:
            if due[0] is None or basis is not None or service is not None:
                raise BackupSchemaError('Ordinary reminders require a date and no maintenance fields.', path)
            continue
        vehicle = row.get('vehicle_id')
        if component not in MAINTENANCE_INTERVALS or vehicle not in units:
            raise BackupSchemaError('Unknown maintenance component or missing vehicle.', path)
        if ((service is not None and services.get(service) != vehicle)
                or row.get('source_service_id') not in (None, service)):
            raise BackupSchemaError('Maintenance reminder and source must refer to the same service and vehicle.', path)
        try:
            calculated = calculate(basis, today, units[vehicle])
        except InvalidFieldError as exc:
            raise BackupSchemaError(exc.error, f'{path}.maintenance_basis') from None
        if (due == (None, None) or (due[1] is not None and units[vehicle] is None)
                or (row.get('recurring') and (due[0] is None or not basis['manual']))
                or (not basis['manual'] and due != calculated)):
            raise BackupSchemaError('Invalid maintenance reminder triggers.', path)
    _check_maintenance_occurrences(records['reminders'])


def _check_maintenance_occurrences(rows):
    active, occurrences, pointers = set(), set(), {}
    for row in rows:
        path = f'reminders[id={row["id"]}]'
        component = row.get('maintenance_component')
        pointer = row.get('source_service_id')
        if pointer is not None:
            # Older backups may have two unselected auto-generated reminders.
            if pointer in pointers and (component or pointers[pointer]):
                raise BackupSchemaError('Another reminder already covers this service next-due date.', path)
            pointers[pointer] = component
        if component is None:
            continue
        service = row.get('maintenance_service_id')
        basis = row['maintenance_basis']
        key = row['vehicle_id'], component
        if not row.get('completed') and not row.get('dismissed'):
            if key in active:
                raise BackupSchemaError('Multiple open reminders for one component.', path)
            active.add(key)
        # A deleted source leaves a protected snapshot. Two deleted services
        # might have shared the same date and odometer reading.
        if service is not None or not basis['manual']:
            occurrence = key, service if service is not None else (basis['date'], basis['odometer'])
            if occurrence in occurrences:
                raise BackupSchemaError('Duplicate maintenance occurrence.', path)
            occurrences.add(occurrence)


def check_maintenance_merge(plan):
    """An incremental restore can map several archive records to one local vehicle."""
    additions = []
    for row in plan.prepared.records.get('reminders', []):
        if not (row.get('maintenance_component') or row.get('source_service_id')):
            continue
        if plan.actions['reminders', row['id']]['action'] != 'create':
            continue
        merged = row.copy()
        for field in ('vehicle_id', 'maintenance_service_id', 'source_service_id'):
            if row.get(field) is None:
                continue
            parent = plan.actions.get((LINKS['reminders'][field], row[field]))
            if parent and parent['target'] is not None:
                merged[field] = parent['target'].id
                if field == 'maintenance_service_id' and parent['target'].vehicle_id != merged['vehicle_id']:
                    raise BackupSchemaError('The destination service belongs to another vehicle.', 'reminders')
            elif parent and parent['action'] == 'create':
                merged[field] = ('new', row[field])
            elif field == 'maintenance_service_id':
                raise BackupSchemaError('The selected maintenance service no longer exists.', 'reminders')
            else:
                merged[field] = None
        additions.append(merged)
    if additions:
        for existing in plan.existing.get('reminders', {}).values():
            if existing.maintenance_component or existing.source_service_id:
                additions.append({field: getattr(existing, field) for field in
                                  ('id', 'vehicle_id', 'completed', 'dismissed', 'source_service_id', *MAINTENANCE_FIELDS)})
        _check_maintenance_occurrences(additions)


def prepare_backup(data, *, validate_domains=True):
    """Validate the full payload before any data is inserted; adapt legacy DTOs.

    Legacy missing fields are reported. Missing currency/distance unit becomes
    explicit NULL (unknown), never the destination model's EUR/km default.
    """
    if not isinstance(data, dict):
        raise BackupSchemaError('Expected a backup object.')
    version = data.get('version', '1.0')
    if not isinstance(version, str) or version not in LEGACY_VERSIONS | set(STRICT_VERSIONS):
        raise BackupSchemaError('Unsupported backup version. Use a compatible GearCargo release.', 'version')
    legacy = version in LEGACY_VERSIONS
    # The fingerprint identifies the file as written, so it is taken before anything is dropped.
    file_fingerprint_source = data
    if version not in _versions_since('4.8'):
        data = _without_retired_data(data)
    warnings = []
    if legacy:
        warnings.append(warning('legacy_incomplete', 'version',
            'Legacy backups omitted records and fields. Missing values cannot be recovered; review the listed gaps.'))
    elif data.get('format') != 'gearcargo-user':
        raise BackupSchemaError('Unsupported backup format.', 'format')
    allowed_root = {'version', 'format', 'exported_at', 'media_included', 'user', 'media', 'warnings'} | (set(MODELS) - set(ENTRY_COLLECTIONS))
    if version in _versions_since(SOURCE_METADATA_SINCE):
        allowed_root |= {'source_namespace', 'source_metadata'}
    required_root = allowed_root - {'warnings'}
    absent_collections = _collections_absent_from(version)
    # Records a file of this version cannot hold are refused, not emptied: appointments, statements and
    # tyres in a 4.4 file were dropped without a word (FIX-249).
    for kind, first in absent_collections.items():
        if data.get(kind):
            raise BackupSchemaError(f'{kind} requires backup format {first}; this file says {version}.', kind)
    required_root -= set(absent_collections)
    if not legacy and (set(data) - allowed_root or required_root - set(data)):
        raise BackupSchemaError('Unsupported or missing backup collection or field.', 'backup')
    if legacy and set(data) - allowed_root:
        warnings.append(warning('unsupported_fields', 'backup',
                                'Unsupported legacy collections or fields were not restored.'))
    if not isinstance(data.get('media', []), list):
        raise BackupSchemaError('Expected a media inventory.', 'media')
    records = {kind: [] for kind in MODELS}
    source_vehicles = _list(data.get('vehicles', []), 'vehicles')
    for i, raw_vehicle in enumerate(source_vehicles):
        raw_vehicle = deepcopy(raw_vehicle)
        if version not in _versions_since(CHARGING_SINCE):
            if raw_vehicle.setdefault('charging_entries', []):
                raise BackupSchemaError('Charging sessions require backup format 4.13.',
                                        f'vehicles[{i}].charging_entries')
        if legacy:
            raw_vehicle.setdefault('id', -(i + 1))
        records['vehicles'].append((deepcopy(raw_vehicle), f'vehicles[{i}]'))
        for kind in ENTRY_COLLECTIONS:
            for j, row in enumerate(_list(raw_vehicle.get(kind, []), f'vehicles[{i}].{kind}')):
                row = deepcopy(row)
                if legacy:
                    row['vehicle_id'] = raw_vehicle.get('id')
                elif row.get('vehicle_id') != raw_vehicle.get('id'):
                    raise BackupSchemaError('Entry vehicle does not match its containing vehicle.', f'vehicles[{i}].{kind}[{j}]')
                if kind == 'charging_entries':
                    field = f'vehicles[{i}].{kind}[{j}].electric_odometer'
                    if version not in _versions_since(ELECTRIC_ODOMETER_SINCE):
                        if row.setdefault('electric_odometer', None) is not None:
                            raise BackupSchemaError('Electric readings require backup format 4.15.', field)
                    # A vehicle's fuel type may have changed since the reading.
                    if row.get('electric_odometer') is not None and distance_unit(raw_vehicle.get('distance_unit')) is None:
                        raise BackupSchemaError('An electric reading needs a vehicle distance unit.', field)
                records[kind].append((row, f'vehicles[{i}].{kind}[{j}]'))
    for kind in MODELS:
        if kind == 'vehicles' or kind in ENTRY_COLLECTIONS:
            continue
        if kind in absent_collections:
            records[kind] = []
            continue
        if not legacy and kind not in data:
            raise BackupSchemaError('Missing record collection.', kind)
        records[kind] = [(deepcopy(row), f'{kind}[{i}]') for i, row in enumerate(_list(data.get(kind, []), kind))]
    normalized = {}
    reviewed_entries = {}
    next_missing_id = -1
    for kind, rows in records.items():
        normalized[kind] = []
        used_ids = set()
        for index, (row, path) in enumerate(rows):
            review = None
            if 'electric_review' in row:
                if kind not in ('fuel_entries', 'charging_entries') or version not in _versions_since(ELECTRIC_REVIEWS_SINCE):
                    raise BackupSchemaError('Electric reviews require a fuel or charging record in format 4.14.', path)
                review = row.pop('electric_review')
                if not isinstance(review, dict):
                    raise BackupSchemaError('Expected an electric review.', f'{path}.electric_review')
            if kind == 'todos' and version not in _versions_since(TASK_OPTIONS_SINCE):
                defaults = dict(estimate_amount=None, estimate_currency=None, reminder_enabled=False,
                                notification_state=None)
                for field, default in defaults.items():
                    if row.setdefault(field, default) is not default:
                        raise BackupSchemaError('Task options require backup format 4.12.', f'{path}.{field}')
            if kind == 'attachments' and version not in _versions_since(TASK_DOCUMENTS_SINCE):
                for field in TASK_DOCUMENT_LINKS:
                    if row.setdefault(field, None) is not None:
                        raise BackupSchemaError('Task documents require backup format 4.16.', f'{path}.{field}')
            if kind == 'inspection_results' and version not in _versions_since(INSPECTION_TASKS_SINCE):
                for field in ('todo_id', 'task_linked_at'):
                    if row.get(field) is not None:
                        raise BackupSchemaError('Inspection tasks require backup format 4.11.', f'{path}.{field}')
                    row[field] = None
            if kind == 'reminders' and version not in _versions_since(MAINTENANCE_REMINDERS_SINCE):
                for field in MAINTENANCE_FIELDS:
                    if row.get(field) is not None:
                        raise BackupSchemaError('Maintenance links require backup format 4.9.', f'{path}.{field}')
                    row[field] = None
            if legacy:
                aliases = {'date': ('entry_date',), 'odometer': ('mileage',),
                           'amount': ('cost', 'total_price', 'total_cost'),
                           'liters': ('volume',), 'price_per_liter': ('price_per_unit',),
                           'total_price': ('total_cost',), 'full_tank': ('is_full_tank',),
                           'policy_type': ('coverage_type',), 'current_mileage': ('initial_mileage',)}
                for canonical, old_names in aliases.items():
                    if canonical not in row:
                        for old in old_names:
                            if old in row:
                                row[canonical] = row[old]
                                break
                if kind == 'todos' and 'completed' not in row and 'status' in row:
                    row['completed'] = row['status'] == 'completed'
                # Missing legacy IDs need archive-local keys for otherwise valid rows.
                if 'id' not in row:
                    row['id'] = next_missing_id
                    next_missing_id -= 1
                missing = set(FIELDS[kind]) - set(row)
                if missing:
                    warnings.append(warning('missing_fields', path,
                        'Unavailable legacy fields: ' + ', '.join(sorted(missing))))
                for field in ('currency', 'distance_unit'):
                    if field in FIELDS[kind] and field not in row:
                        row[field] = None
                if kind == 'vehicles':
                    row.setdefault('name', 'Imported Vehicle')
                # Preserve old adapter defaults, but expose them above as gaps.
                if kind in ENTRY_COLLECTIONS:
                    row.setdefault('date', utc_today().isoformat())
                if kind == 'attachments':
                    row.setdefault('filename', row.get('original_filename') or 'attachment')
                for field, value in list(row.items()):
                    if field in FIELDS[kind] and isinstance(inspect(MODELS[kind]).columns[field].type, Date) and not isinstance(inspect(MODELS[kind]).columns[field].type, DateTime):
                        if isinstance(value, str) and 'T' in value:
                            try:
                                row[field] = datetime.fromisoformat(value.replace('Z', '+00:00')).date().isoformat()
                            except ValueError:
                                raise BackupSchemaError('Invalid date.', f'{path}.{field}') from None
            else:
                if kind == 'reminders' and version in ('4.0', '4.1', '4.2', '4.3'):
                    for field in ('repeat_mileage', 'recurrence_anchor_date', 'notification_state'):
                        row.setdefault(field, None)
                if kind == 'vehicles' and version in ('4.0', '4.1', '4.2'):
                    row.setdefault('purchase_currency', None)
                if version == '4.0' and kind in ('reminders', 'todos'):
                    row.setdefault('completed_from_id', None)
                extras = set(row) - set(FIELDS[kind]) - (set(ENTRY_COLLECTIONS) if kind == 'vehicles' else set())
                missing = set(FIELDS[kind]) - set(row)
                if extras or missing:
                    raise BackupSchemaError('Unsupported or missing record fields: ' + ', '.join(sorted(extras | missing)), path)
                if kind == 'vehicles' and any(k not in row for k in ENTRY_COLLECTIONS):
                    raise BackupSchemaError('Missing vehicle entry collection.', path)
            values = {field: _parse_field(MODELS[kind], field, row[field], f'{path}.{field}', validate_domains=validate_domains)
                      for field in FIELDS[kind] if field in row}
            if kind == 'todos':
                _validate_task_options(values, path)
            if review is not None:
                from app.services.electric_review_backup import validate_review
                validate_review(kind, values, review, f'{path}.electric_review')
                values['_electric_review'] = review
                reviewed_entries[values['id']] = kind
            if kind == 'charging_entries' and validate_domains:
                from app.services.charging import validate_session
                from app.utils.entryparse import InvalidFieldError
                try:
                    validate_session(values, historical=review is not None)
                except InvalidFieldError as exc:
                    raise BackupSchemaError(exc.error, f'{path}.{exc.field}' if exc.field else path) from None
            for field in FIELDS[kind]:
                column = inspect(MODELS[kind]).columns[field]
                if field not in values and not column.nullable and column.default is None:
                    raise BackupSchemaError('Missing required record field.', f'{path}.{field}')
            source_id = values['id']
            if source_id is None or source_id == 0 or source_id in used_ids or (not legacy and source_id < 0):
                raise BackupSchemaError('Missing, duplicate or invalid record ID.', path)
            used_ids.add(source_id)
            normalized[kind].append(values)
    # Entry IDs share a single SQL table, even though the archive nests categories.
    entry_ids = [row['id'] for kind in ENTRY_COLLECTIONS for row in normalized[kind]]
    if not legacy and len(entry_ids) != len(set(entry_ids)):
        raise BackupSchemaError('Duplicate entry ID across categories.', 'vehicles')
    ids = {kind: {row['id'] for row in rows} for kind, rows in normalized.items()}
    ids['entries'] = set(entry_ids)
    # An older backup numbered each expense category on its own, so one number can be a fuel
    # entry and a service at once. A link to such a number does not say which (FIX-243).
    categories_of_entry = {}
    for kind in ENTRY_COLLECTIONS:
        for row in normalized[kind]:
            categories_of_entry.setdefault(row['id'], []).append(kind)
    for kind, rows in normalized.items():
        for row in rows:
            for field, target in LINKS.get(kind, {}).items():
                ref = row.get(field)
                if target == 'entries' and len(categories_of_entry.get(ref, ())) > 1:
                    raise BackupSchemaError(
                        f'This link names expense {ref}, which this backup uses for more than one kind of expense '
                        f'({", ".join(categories_of_entry[ref])}). The backup does not say which one is meant.',
                        f'{kind}[id={row["id"]}].{field}')
                if ref is not None and ref not in ids[target]:
                    if not legacy:
                        raise BackupSchemaError('Referenced record is absent from this backup.', f'{kind}[id={row["id"]}].{field}')
                    warnings.append(warning('unmatched_reference', f'{kind}[id={row["id"]}].{field}',
                                            'Referenced record is absent; the link or record will not be restored.'))
                    # Missing parent is handled as a skipped record by importer.
                    if field != 'vehicle_id':
                        row[field] = None
            if kind == 'due_dismissals':
                target = DUE_TARGETS.get(row.get('kind'))
                if not target or row.get('ref_id') not in ids[target]:
                    raise BackupSchemaError('Unsupported or missing dismissal target.', f'due_dismissals[id={row["id"]}]')
    for kind in ('reminders', 'todos'):
        origins = [row['completed_from_id'] for row in normalized[kind] if row.get('completed_from_id') is not None]
        if len(origins) != len(set(origins)):
            raise BackupSchemaError('Multiple successors reference the same completion.', kind)
        if any(row.get('completed_from_id') == row['id'] for row in normalized[kind]):
            raise BackupSchemaError('A recurring record cannot succeed itself.', kind)
    _validate_maintenance_reminders(normalized)
    if normalized['inspection_results']:
        from app.services.inspection_backup import validate_inspections, validate_task_links
        validate_inspections(normalized['inspection_results'])
        validate_task_links(normalized['inspection_results'], normalized['todos'])
    from app.services.reconciliation import validate_backup_reconciliation
    validate_backup_reconciliation(normalized)
    from app.services.attachment_consistency import validate_archive
    validate_archive(normalized)
    from app.services.tire_lifecycle import validate_backup_tires
    validate_backup_tires(normalized)
    from app.services.appointments import validate_backup_appointments
    validate_backup_appointments(normalized)
    normalized['tire_fitments'].sort(key=lambda row: (row['date'], row['id']))
    source_user = data.get('user', {})
    if not isinstance(source_user, dict) or (not legacy and set(source_user) != {'preferences'}):
        raise BackupSchemaError('Unsupported account data.', 'user')
    prefs = source_user.get('preferences', {})
    if not isinstance(prefs, dict):
        raise BackupSchemaError('Expected preference fields.', 'user.preferences')
    allowed_prefs = set(PREFERENCE_FIELDS) | {'preferences'}
    if not legacy and set(prefs) != allowed_prefs:
        raise BackupSchemaError('Unsupported or missing account preference.', 'user.preferences')
    parsed_prefs = {k: _parse_field(User, k, v, f'user.preferences.{k}')
                    for k, v in prefs.items() if k in PREFERENCE_FIELDS}
    json_prefs = prefs.get('preferences', {})
    if not isinstance(json_prefs, dict) or (not legacy and set(json_prefs) - set(PREFERENCE_JSON_KEYS)):
        raise BackupSchemaError('Unsupported portable preference data.', 'user.preferences.preferences')
    json_prefs = _parse_field(User, 'preferences', json_prefs, 'user.preferences.preferences')
    parsed_prefs['preferences'] = _portable_preferences(json_prefs, normalized['vehicles'])
    media_included = data.get('media_included', True if legacy else False)
    if not isinstance(media_included, bool):
        raise BackupSchemaError('Expected a boolean.', 'media_included')
    from app.services.import_identity import digest
    namespace = data.get('source_namespace')
    if namespace is not None and (not isinstance(namespace, str) or not namespace or len(namespace) > 160):
        raise BackupSchemaError('Invalid source namespace.', 'source_namespace')
    prepared = PreparedBackup(version, normalized, parsed_prefs, warnings, media_included,
                              namespace=namespace or 'backup:file:' + digest(file_fingerprint_source), batch_key=digest(file_fingerprint_source))
    prepared.origins = parse_source_metadata(data.get('source_metadata', []), ids, reviewed_entries)
    return prepared


def _assign(record, values, *, inserting=False):
    """Preserve explicit NULL even on nullable columns with an ORM default."""
    for field, value in values.items():
        column = inspect(type(record)).columns[field]
        if inserting and value is None and column.default is not None and not isinstance(column.type, JSON):
            value = null()
        setattr(record, field, value)


def import_records(user, prepared, merge_mode, id_maps, attachment_paths, *, conflict_policy='reject', preview_token=None):
    """Restore an already validated record graph; caller controls commit/media IO.

    Only an owner-scoped source identity can suppress a replay. Content equality
    is advisory; changed source data requires an explicit keep-existing decision.
    """
    if merge_mode not in ('merge', 'replace'):
        raise BackupSchemaError('Unsupported merge mode.', 'merge_mode')
    warnings = list(prepared.warnings)
    summary = {kind: 0 for kind in MODELS}
    summary.update(skipped_duplicates=0, skipped_unmatched_policies=0,
                   skipped_records=0, source_version=prepared.version,
                   format_version=USER_BACKUP_VERSION, warnings=warnings,
                   media_included=prepared.media_included)
    for kind in (*MODELS, 'entries'):
        id_maps.setdefault(kind, {})
    from app.services.import_identity import ImportPlan, lock_imports
    lock_imports(user.id)
    plan = ImportPlan(user, prepared)
    plan.validate_apply(conflict_policy, preview_token)
    if prepared.import_format == 'backup' and 'dashboard_layout' not in prepared.preferences.get('preferences', {}):
        dashboard_layout.clear_dangling_favourite(user)
    plan.begin(conflict_policy)
    summary.update(plan.result())
    summary['skipped_conflicts'] = 0
    created = {}
    # All links except the vehicle parent are assigned in a second pass, after
    # all archive-local IDs have destination mappings (including cycles).
    for kind, rows in prepared.records.items():
        model = MODELS[kind]
        for row in rows:
            source_id = row['id']
            fields = {k: deepcopy(v) for k, v in row.items() if k != 'id' and not k.startswith('_') and k not in LINKS.get(kind, {})}
            if kind == 'due_dismissals':
                fields.pop('ref_id', None)  # nonnullable; target available after earlier collections
                target = DUE_TARGETS[row['kind']]
                fields['ref_id'] = id_maps[target].get(row['ref_id'])
                if fields['ref_id'] is None:
                    summary['skipped_records'] += 1
                    continue
            if 'vehicle_id' in row:
                old_vehicle = row['vehicle_id']
                fields['vehicle_id'] = id_maps['vehicles'].get(old_vehicle) if old_vehicle is not None else None
                if old_vehicle is not None and fields['vehicle_id'] is None:
                    summary['skipped_records'] += 1
                    if kind == 'insurance_policies':
                        summary['skipped_unmatched_policies'] += 1
                    continue
            if kind in TIRE_COLLECTIONS + APPOINTMENT_COLLECTIONS + STATEMENT_COLLECTIONS:
                for field, target in LINKS.get(kind, {}).items():
                    if not inspect(model).columns[field].nullable and field != 'vehicle_id':
                        fields[field] = id_maps[target].get(row[field])
                        if fields[field] is None:
                            raise BackupSchemaError('Lifecycle parent is unavailable in this restore.', kind)
            decision = plan.actions[(kind, source_id)]
            if decision['action'] != 'create':
                obj = decision['target']
                if decision['action'] == 'exact_repeat':
                    summary['skipped_duplicates'] += 1
                else:
                    summary['skipped_conflicts'] += 1
                if obj is None:
                    summary['skipped_records'] += 1
                    continue
            else:
                obj = model(user_id=user.id)
                _assign(obj, fields, inserting=True)
                if kind == 'attachments':
                    from app.routes.attachments import safe_attachment_mime
                    obj.filepath = attachment_paths[source_id]
                    # The type of the file as stored, not of the name it was uploaded under (FIX-090).
                    obj.file_type = safe_attachment_mime(os.path.basename(obj.filepath))
                db.session.add(obj)
                db.session.flush()
                summary[kind] += 1
                created[(kind, source_id)] = (obj, row)
            plan.remember((kind, source_id), obj)
            id_maps[kind][source_id] = obj.id
            if kind in ENTRY_COLLECTIONS:
                id_maps['entries'][source_id] = obj.id
    for (kind, source_id), (obj, row) in created.items():
        for field, target in LINKS.get(kind, {}).items():
            if field != 'vehicle_id' and field in row:
                mapped = id_maps[target].get(row[field]) if row[field] is not None else None
                if field == 'completed_from_id' and mapped is not None:
                    with db.session.no_autoflush:
                        successor = MODELS[kind].query.filter_by(completed_from_id=mapped).first()
                    if successor is not None and successor.id != obj.id:
                        raise BackupSchemaError('This completion already has a successor in the destination. Review the records or restore into an empty account.', f'{kind}[id={source_id}].{field}')
                setattr(obj, field, mapped)
        # Link assignment may trigger onupdate: preserve the stored timestamp.
        if 'updated_at' in row:
            obj.updated_at = row['updated_at']
            flag_modified(obj, 'updated_at')
    for key, value in prepared.preferences.items():
        if key == 'preferences':
            portable = dict(value)
            layout = portable.pop('dashboard_layout', None)
            if layout is not None:
                # Replays may keep an existing vehicle that has since been archived.
                mapped = id_maps['vehicles'].get(layout['favourite_vehicle_id'])
                portable['dashboard_layout'] = {
                    **layout, 'favourite_vehicle_id': dashboard_layout.active_vehicle_id(user, mapped, lock=True),
                }
            user.preferences = {**(user.preferences or {}), **portable}
        else:
            setattr(user, key, value)
    from app.services.fuel_efficiency import recalculate_efficiencies
    for vehicle_id in {obj.vehicle_id for (kind, _), (obj, _) in created.items() if kind == 'fuel_entries'}:
        recalculate_efficiencies(vehicle_id, user.id)
    # Rebuilding derived fields must not erase imported source timestamps.
    for (kind, _), (obj, row) in created.items():
        if kind in ('vehicles', 'fuel_entries') and 'updated_at' in row:
            obj.updated_at = row['updated_at']
            flag_modified(obj, 'updated_at')
    from app.services.tire_lifecycle import validate_vehicle
    db.session.flush()
    for vehicle_id in {obj.vehicle_id for (kind, _), (obj, _) in created.items() if kind in TIRE_COLLECTIONS}:
        validate_vehicle(vehicle_id)
    # Assign the fresh local revision only after the fuel rebuild and link
    # updates have finished. A replay must never revive a stale undo.
    for obj, row in created.values():
        if '_electric_review' in row:
            review = row['_electric_review']
            db.session.add(ElectricReview(entry_id=obj.id, original=review['original'], events=review['events'],
                                          revision=obj.revision if review['undo_available'] else None))
    from app.services.reconciliation import validate_restored_allocations
    validate_restored_allocations(user.id)
    summary['new_records'] = len(created)
    summary['exact_repeats'] = summary['skipped_duplicates']
    return summary


def _claims_another_record(user, identity):
    """Whether a saved identity gives the number of one of this account's records to a different record.

    FIX-232: such links were written when a copy came back from another account. In a backup the
    record itself claims its number, so the link would make two rows claim it and no import takes that.
    """
    from app.services.import_identity import is_native_claim
    if not is_native_claim(user, identity.namespace, identity.source_id):
        return False
    record_id = int(identity.source_id)
    if record_id == identity.target_id:
        return False
    model = MODELS.get(identity.entity_kind)
    return model is not None and model.query.filter_by(id=record_id, user_id=user.id).first() is not None


def export_source_metadata(user, reviewed_entries, left_out=None):
    """Portable active provenance; deleted-target tombstones remain operational.

    `left_out` collects the identities that are not exported because they claim another record's number.
    """
    from app.models import ImportIdentity, ImportBatch
    from app.services.import_identity import created_stamp
    result = []
    for identity in ImportIdentity.query.filter_by(user_id=user.id).order_by(ImportIdentity.id):
        if _claims_another_record(user, identity):
            if left_out is not None:
                left_out.append(identity)
            continue
        # A reviewed entry retains the identity of the original source kind.
        # Restrict that exception to the two interchangeable review targets.
        target_kind = identity.entity_kind
        if target_kind in ('fuel_entries', 'charging_entries'):
            target_kind = reviewed_entries.get(identity.target_id, target_kind)
        model = MODELS.get(target_kind)
        target = model.query.filter_by(id=identity.target_id, user_id=user.id).first() if model else None
        if target is None or created_stamp(target) != identity.target_created_at:
            continue
        first = db.session.get(ImportBatch, identity.first_batch_id)
        last = db.session.get(ImportBatch, identity.last_batch_id)
        inherited = next((origin for origin in first.metadata_json.get('origins', [])
                          if origin['kind'] == identity.entity_kind and origin['namespace'] == identity.namespace
                          and origin['source_id'] == identity.source_id), None)
        first_key = inherited['first_batch'] if inherited else first.batch_key
        last_key = inherited['last_batch'] if inherited and first.id == last.id else last.batch_key
        result.append(dict(kind=identity.entity_kind, target_id=identity.target_id,
            namespace=identity.namespace, source_id=identity.source_id, source_hash=identity.source_hash,
            source_payload=identity.source_payload, original_payload=identity.original_payload,
            first_batch=first_key, last_batch=last_key))
    return result


def parse_source_metadata(raw, ids, reviewed_entries):
    from app.services.import_identity import digest
    parsed, seen = {}, set()
    for row in _list(raw, 'source_metadata'):
        allowed = {'kind', 'target_id', 'namespace', 'source_id', 'source_hash', 'source_payload', 'original_payload', 'first_batch', 'last_batch'}
        if (not isinstance(row, dict) or set(row) != allowed or not isinstance(row['kind'], str)
                or row['kind'] not in MODELS or type(row['target_id']) is not int):
            raise BackupSchemaError('Invalid source metadata target.', 'source_metadata')
        target_kind = row['kind']
        if target_kind in ('fuel_entries', 'charging_entries'):
            target_kind = reviewed_entries.get(row['target_id'], target_kind)
        if row['target_id'] not in ids[target_kind]:
            raise BackupSchemaError('Invalid source metadata target.', 'source_metadata')
        if any(not isinstance(row[key], str) or not 1 <= len(row[key]) <= 160 for key in ('namespace', 'source_id')):
            raise BackupSchemaError('Invalid source identity.', 'source_metadata')
        if not isinstance(row['source_payload'], dict) or not isinstance(row['original_payload'], dict) or digest(row['source_payload']) != row['source_hash']:
            raise BackupSchemaError('Invalid source metadata fingerprint.', 'source_metadata')
        if any(not isinstance(row[key], str) or len(row[key]) != 64 or any(c not in '0123456789abcdef' for c in row[key]) for key in ('first_batch', 'last_batch', 'source_hash')):
            raise BackupSchemaError('Invalid source batch fingerprint.', 'source_metadata')
        key = (row['namespace'], row['kind'], row['source_id'])
        if key in seen:
            raise BackupSchemaError('Duplicate source identity.', 'source_metadata')
        seen.add(key)
        parsed.setdefault((target_kind, row['target_id']), []).append(deepcopy(row))
    return parsed
