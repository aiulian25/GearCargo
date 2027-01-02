"""FIX-249: a file declaring a format older than a collection is refused when that collection has records."""
import pytest

from app import db
from app.models import Vehicle
from app.routes.backup import gather_user_data
from app.services.backup_schema import BackupSchemaError, prepare_backup

# (collection, the last format without it, the format that introduced it)
INTRODUCED = [
    ('tire_sets', '4.4', '4.5'), ('tires', '4.4', '4.5'),
    ('appointments', '4.5', '4.6'),
    ('statement_batches', '4.6', '4.7'),
    ('inspection_results', '4.9', '4.10'),
]
ONE_ROW = [{'id': 1}]


@pytest.fixture()
def export(user):
    db.session.add(Vehicle(user_id=user.id, name='Car'))
    db.session.commit()
    return gather_user_data(user, False)


@pytest.mark.parametrize('kind, older, _introduced', INTRODUCED)
def test_a_populated_collection_older_than_its_format_is_refused_by_name(export, kind, older, _introduced):
    with pytest.raises(BackupSchemaError) as refused:
        prepare_backup({**export, 'version': older, kind: ONE_ROW})
    assert refused.value.issue['path'] == kind and older in str(refused.value)


@pytest.mark.parametrize('kind, older, _introduced', INTRODUCED)
@pytest.mark.parametrize('variant', ['absent', 'empty'])
def test_an_absent_or_empty_collection_in_an_older_file_is_accepted(export, kind, older, _introduced, variant):
    document = {**export, 'version': older, kind: []}
    if variant == 'absent':
        document.pop(kind)
    prepared = prepare_backup(document)
    assert prepared.records[kind] == [] and len(prepared.records['vehicles']) == 1


@pytest.mark.parametrize('kind, _older, introduced', INTRODUCED)
def test_a_file_of_the_introducing_format_is_not_refused_for_the_collection(export, kind, _older, introduced):
    try:
        prepare_backup({**export, 'version': introduced, kind: ONE_ROW})
    except BackupSchemaError as refusal:
        assert 'requires backup format' not in str(refusal)
