"""Planning fields shared by ordinary tasks and inspection follow-up."""
from app.utils.entryparse import InvalidFieldError


def apply_task_options(todo, data, user):
    """Apply a validated draft after its due date has been set."""
    if 'notification_state' in data:
        raise InvalidFieldError('validation.invalidValue', 'Delivery state is read-only.', 'notification_state')

    if 'estimate_amount' in data:
        amount = data['estimate_amount']
        currency = data.get('estimate_currency')
        if amount is None:
            if currency is not None:
                raise InvalidFieldError('validation.invalidNumber', 'An estimate needs an amount.', 'estimate_amount')
            todo.estimate_currency = None
        else:
            # A new estimate uses the profile default. An amount-only edit
            # must never silently relabel the original amount after a move.
            todo.estimate_currency = currency or todo.estimate_currency or user.chosen_currency
        todo.estimate_amount = amount
    elif 'estimate_currency' in data:
        raise InvalidFieldError('validation.invalidNumber', 'Submit the amount with its currency.', 'estimate_amount')

    if data.get('reminder_enabled') and todo.due_date is None:
        raise InvalidFieldError('validation.required', 'A task reminder needs a due date.', 'due_date')
    if todo.due_date is None:
        todo.reminder_enabled = False
    elif 'reminder_enabled' in data:
        todo.reminder_enabled = data['reminder_enabled']


def successor_options(todo):
    """Each recurrence has its own delivery cycle, even after a retry."""
    return dict(estimate_amount=todo.estimate_amount, estimate_currency=todo.estimate_currency,
                reminder_enabled=todo.reminder_enabled)


class TaskVehicleArchived(Exception):
    """A recurring task of an archived vehicle would put its next occurrence on that vehicle."""


RECURRENCE_STEP_UNITS = {'daily': 'days', 'weekly': 'weeks', 'monthly': 'months', 'yearly': 'years'}


def complete_task(todo):
    """Mark a task done and give a recurring one its next occurrence, once. Returns that occurrence, if any.

    Both ways of completing a task use this (FIX-054). Completion through the general update used
    to mark the task done only, and the dedicated action then found it done and added nothing, so
    a weekly task simply ended. A task that is already done changes nothing and reports the next
    occurrence it has.
    """
    from dateutil.relativedelta import relativedelta

    from app import db
    from app.models.todo import Todo

    next_occurrence = Todo.query.filter_by(completed_from_id=todo.id).first()
    if todo.completed:
        return next_occurrence
    if todo.recurring and todo.vehicle and todo.vehicle.archived:
        raise TaskVehicleArchived()
    todo.mark_complete()
    step_unit = RECURRENCE_STEP_UNITS.get(todo.frequency)
    repeats = todo.recurring and step_unit and todo.due_date
    if next_occurrence is not None or not repeats:
        return next_occurrence
    next_occurrence = Todo(
        completed_from_id=todo.id, user_id=todo.user_id, vehicle_id=todo.vehicle_id, title=todo.title,
        description=todo.description, due_date=todo.due_date + relativedelta(**{step_unit: todo.frequency_value or 1}),
        priority=todo.priority, recurring=True, frequency=todo.frequency, frequency_value=todo.frequency_value,
        completed=False, **successor_options(todo))
    db.session.add(next_occurrence)
    return next_occurrence
