"""Reminders and to-dos in the vehicle timeline (FIX-020).

Expenses, reminders and to-dos live in three tables that number their rows
independently. The combined feed pages over the keys of all three in one
order, so a page boundary never repeats or skips a row; each row is then read
from its own table. A task has a due date or none: undated ones come last.
"""
from sqlalchemy import func, literal, select, union_all

from app import db
from app.models import Entry, Reminder, Todo
from app.utils.timeutils import isoformat_utc

ENTRY_KIND = 'entry'
TASK_MODELS = {'reminder': Reminder, 'todo': Todo}


def task_item(kind, task):
    """A reminder or to-do as a timeline row. It carries no cost: a task is not spending."""
    return {
        'id': task.id,
        'type': kind,
        'title': task.title,
        'description': task.title,
        'date': task.due_date.isoformat() if task.due_date else None,
        'completed': bool(task.completed),
        'vehicle_id': task.vehicle_id,
        'created_at': isoformat_utc(task.created_at) if task.created_at else None,
    }


def _owned(model, vehicle_id, user_id):
    return (model.vehicle_id == vehicle_id, model.user_id == user_id)


def _undated_last(day):
    """Newest first, rows without a date after every dated one."""
    return (day.is_(None), day.desc())


CHARGING_TYPE = 'charging'


def feed_totals(vehicle_id, user_id):
    """(rows in the combined feed, charging sessions among them), in one read."""
    def counted(model, *conditions):
        return select(func.count(model.id)).where(*_owned(model, vehicle_id, user_id), *conditions).scalar_subquery()

    entries, charging, *tasks = db.session.execute(select(
        counted(Entry), counted(Entry, Entry.type == CHARGING_TYPE),
        *(counted(model) for model in TASK_MODELS.values()))).one()
    return entries + sum(tasks), charging


def task_page(kind, vehicle_id, user_id, offset, limit):
    """(timeline rows, total) for the reminder or to-do filter."""
    model = TASK_MODELS[kind]
    owned = model.query.filter(*_owned(model, vehicle_id, user_id))
    rows = owned.order_by(*_undated_last(model.due_date), model.id.desc()).offset(offset).limit(limit).all()
    return [task_item(kind, row) for row in rows], owned.count()


def combined_keys(vehicle_id, user_id, offset, limit):
    """[(kind, id)] of one page of the combined feed, where kind is 'entry', 'reminder' or 'todo'."""
    def keys(model, kind, day):
        return select(day.label('day'), literal(kind).label('kind'), model.id.label('id')).where(
            *_owned(model, vehicle_id, user_id))

    feed = union_all(keys(Entry, ENTRY_KIND, Entry.date),
                     *(keys(model, kind, model.due_date) for kind, model in TASK_MODELS.items())).subquery()
    page = select(feed.c.kind, feed.c.id).order_by(
        *_undated_last(feed.c.day), feed.c.kind, feed.c.id.desc()).offset(offset).limit(limit)
    return [(row.kind, row.id) for row in db.session.execute(page)]


def tasks_by_key(keys):
    """{(kind, id): timeline row} for the task keys of a page."""
    found = {}
    for kind, model in TASK_MODELS.items():
        ids = [row_id for row_kind, row_id in keys if row_kind == kind]
        if ids:
            found.update({(kind, row.id): task_item(kind, row) for row in model.query.filter(model.id.in_(ids))})
    return found
