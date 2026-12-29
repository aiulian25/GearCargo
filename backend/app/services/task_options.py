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
