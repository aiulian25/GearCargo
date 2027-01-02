"""FIX-243: an older backup's receipt link to an expense number two categories share is refused."""
import pytest

from app.models import Attachment, FuelEntry, ServiceEntry, Vehicle
from app.routes.backup import import_backup_data
from app.services.backup_schema import BackupSchemaError

FUEL = {'id': 8, 'date': '2026-02-01T00:00:00', 'amount': 70, 'liters': 40, 'odometer': 1000}
SERVICE = {'id': 8, 'date': '2026-01-01T00:00:00', 'amount': 50, 'title': 'Service'}
RECEIPT = {'id': 12, 'vehicle_id': 1, 'entry_id': 8, 'filename': 'receipt.pdf', 'original_filename': 'receipt.pdf'}


def legacy_backup(*, fuel=(), services=(), attachments=(), services_first=False):
    collections = [('service_entries', list(services)), ('fuel_entries', list(fuel))]
    car = {'id': 1, 'name': 'Old car', **dict(collections if services_first else reversed(collections))}
    return {'version': '2.0', 'vehicles': [car], 'attachments': list(attachments)}


def nothing_was_written(user):
    return (Vehicle.query.filter_by(user_id=user.id).count() == 0 and FuelEntry.query.count() == 0
            and ServiceEntry.query.count() == 0 and Attachment.query.count() == 0)


@pytest.mark.parametrize('services_first', [False, True])
def test_a_receipt_naming_a_number_shared_by_fuel_and_service_is_refused(user, services_first):
    backup = legacy_backup(fuel=[FUEL], services=[SERVICE], attachments=[RECEIPT], services_first=services_first)

    with pytest.raises(BackupSchemaError) as refused:
        import_backup_data(user, backup)

    assert 'fuel_entries' in str(refused.value) and 'service_entries' in str(refused.value)
    assert refused.value.issue['path'] == 'attachments[id=12].entry_id'
    assert nothing_was_written(user)


def test_a_receipt_naming_a_number_only_one_category_uses_is_linked(user):
    backup = legacy_backup(fuel=[{**FUEL, 'id': 9}], services=[SERVICE], attachments=[RECEIPT])

    import_backup_data(user, backup)

    assert Attachment.query.one().entry_id == ServiceEntry.query.one().id


def test_shared_numbers_that_no_receipt_names_are_still_imported(user):
    unlinked = {**RECEIPT, 'entry_id': None}

    import_backup_data(user, legacy_backup(fuel=[FUEL], services=[SERVICE], attachments=[unlinked]))

    assert (FuelEntry.query.count(), ServiceEntry.query.count(), Attachment.query.one().entry_id) == (1, 1, None)
