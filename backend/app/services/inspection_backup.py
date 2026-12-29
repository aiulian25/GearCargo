"""Validate portable checklist history before applying any recovery writes."""
import re

from app.models.inspection import VALID_STATUSES
from app.services.backup_schema import BackupSchemaError
from app.services.inspections import SEASONAL_CHECKLISTS, season_year, valid_text
from app.utils.timeutils import utc_today


def _invalid(message):
    raise BackupSchemaError(message, 'inspection_results')


def validate_task_links(rows, todos):
    """Check the account-scoped task graph on both export and restore."""
    tasks = {todo['id']: todo['vehicle_id'] for todo in todos}
    linked = set()
    for row in rows:
        task_id, stamp = row['todo_id'], row['task_linked_at']
        if stamp is not None and (stamp < row['created_at'] or (row['reset_at'] and stamp > row['reset_at'])):
            _invalid('The task link falls outside the inspection.')
        if task_id is None:
            # A timestamp alone represents an intentionally deleted task.
            continue
        if stamp is None or task_id in linked or tasks.get(task_id) != row['vehicle_id']:
            _invalid('The inspection must link to one distinct task on its own vehicle.')
        linked.add(task_id)


def validate_inspections(rows):
    """Removed custom items need only their saved identifier and label."""
    # Each reset closes the entire occurrence, even rows for removed items.
    seasons = {}
    for row in rows:
        checklist, item = row['checklist_id'], row['item_id']
        year, number = row['season_year'], row['occurrence']
        if checklist not in SEASONAL_CHECKLISTS or not 1899 <= year <= 9999 or number < 1:
            _invalid('Invalid checklist, season or inspection number.')
        if item in SEASONAL_CHECKLISTS[checklist]['items']:
            if row['custom_label'] is not None:
                _invalid('A built-in inspection item cannot have a custom label.')
        elif not re.fullmatch(r'custom_[0-9a-f]{12}', item) or not valid_text(row['custom_label']):
            _invalid('Invalid inspection item or missing custom label.')
        note = row['note']
        if row['status'] not in VALID_STATUSES or (note is not None and (
                row['status'] != 'failed' or not valid_text(note))):
            _invalid('Invalid inspection result or note.')
        reset = row['reset_at']
        if row['created_at'] > row['updated_at'] or (reset and reset < row['updated_at']):
            _invalid('Invalid inspection timestamps.')
        season = seasons.setdefault((row['vehicle_id'], checklist, year), {})
        stamp, items = season.setdefault(number, (reset, set()))
        if reset != stamp or item in items:
            _invalid('Inconsistent reset or duplicate result for an inspection item.')
        items.add(item)
    for season in seasons.values():
        if max(season) != len(season) or any(
                stamp is None and number != len(season) for number, (stamp, _) in season.items()):
            _invalid('Missing inspection occurrence or incomplete reset history.')
    for row in rows:
        if row['occurrence'] > 1:
            season = seasons[row['vehicle_id'], row['checklist_id'], row['season_year']]
            if row['created_at'] < season[row['occurrence'] - 1][0]:
                _invalid('Inspection started before the previous reset.')


def check_inspection_merge(plan):
    """Never splice unrelated inspections or reopen closed destination work."""
    kind = 'inspection_results'
    existing = plan.existing[kind].values()
    groups = {}
    latest = {}
    linked = {record.todo_id for record in existing if record.todo_id is not None}
    today = utc_today()
    for record in existing:
        key = record.vehicle_id, record.checklist_id, record.season_year, record.occurrence
        groups.setdefault(key, []).append(record)
        if key[2] <= today.year:
            latest[key[:2]] = max(key[2], latest.get(key[:2], 0))
    remapped, matched, additions = {}, set(), []
    for row in plan.prepared.records[kind]:
        parent = plan.actions['vehicles', row['vehicle_id']]
        decision = plan.actions[kind, row['id']]
        if parent['target'] is None and parent['action'] != 'create':
            # A removed destination vehicle cannot acquire new children.
            continue
        vehicle = parent['target'].id if parent['target'] else ('new', row['vehicle_id'])
        key = vehicle, row['checklist_id'], row['season_year'], row['occurrence']
        if remapped.setdefault(key, row['vehicle_id']) != row['vehicle_id']:
            _invalid('Several vehicles would share the same inspection occurrence.')
        target = decision['target']
        if row['todo_id'] is not None:
            task = plan.actions['todos', row['todo_id']]
            local = task['target']
            if decision['action'] == 'create':
                if local is None and task['action'] != 'create':
                    _invalid('The destination task has been deleted.')
                if local is not None:
                    if local.vehicle_id != vehicle or local.id in linked:
                        _invalid('The destination task belongs to another vehicle or inspection.')
                    linked.add(local.id)
            elif task['action'] == 'create':
                # Keeping a changed or removed result must not import a
                # second task with no inspection pointing to it.
                _invalid('Cannot add a new task to an existing or removed inspection during a merge.')
            elif local is not None and (local.vehicle_id != vehicle or target is None or target.todo_id != local.id):
                _invalid('The destination task belongs to another vehicle or inspection.')
        if target is not None:
            target_key = target.vehicle_id, target.checklist_id, target.season_year, target.occurrence
            if key != target_key or row['item_id'] != target.item_id:
                _invalid('The destination inspection belongs to another vehicle, occurrence or item.')
            matched.add(key)
        elif decision['action'] == 'create':
            additions.append((key, row))
    if not additions:
        return
    # New items can extend a known, still-open occurrence. A fresh vehicle
    # or a new season has no destination rows to collide with.
    additions_by_season = {}
    for key, row in additions:
        if key in groups and (key not in matched or groups[key][0].reset_at is not None):
            _invalid('An independent or closed inspection already occupies this occurrence.')
        if key in groups and key[2] != max(latest.get(key[:2], 0), season_year(key[1], plan.user.preferences or {}, today)):
            _invalid('A past inspection cannot receive new items.')
        additions_by_season.setdefault(key[:3], []).append({**row, 'vehicle_id': key[0]})
    for key, records in groups.items():
        if key[:3] in additions_by_season:
            for record in records:
                additions_by_season[key[:3]].append({
                    field: getattr(record, field) for field in
                    ('vehicle_id', 'checklist_id', 'season_year', 'occurrence', 'item_id',
                     'custom_label', 'status', 'note', 'created_at', 'updated_at', 'reset_at')
                })
    for season in additions_by_season.values():
        validate_inspections(season)
