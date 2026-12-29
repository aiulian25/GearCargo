"""Vehicle signals used by Checklists, independent of the seasonal lists."""
from sqlalchemy import func, literal, union_all

from app import db
from app.models import Reminder, ServiceEntry, Vehicle
from app.services.due import upcoming_expiries
from app.services.maintenance_reminders import unclaimed_followup
from app.services.fuel_efficiency import weighted_efficiency_by_vehicle


EXPIRY_DAYS = 60


def next_services(user_id, vehicle_ids, today, *, include_ref=False):
    """The same upcoming service for a stats card and its garage recommendation.

    A reminder wins a date tie, then a scheduled service, then a next-due
    pointer. Break ties within a source by ID. The dashboard's horizon and
    its cap on the total number of items do not apply to these dates.
    """
    reminders = db.select(
        Reminder.vehicle_id, Reminder.due_date.label('day'), literal(0).label('priority'),
        Reminder.id, Reminder.title,
    ).where(
        Reminder.user_id == user_id, Reminder.vehicle_id.in_(vehicle_ids),
        Reminder.completed.is_(False), Reminder.dismissed.is_(False),
        Reminder.due_date >= today,
    )

    def services(day, priority):
        label = func.coalesce(func.nullif(ServiceEntry.title, ''), func.nullif(ServiceEntry.service_type, ''))
        return db.select(
            ServiceEntry.vehicle_id, day, literal(priority), ServiceEntry.id, label,
        ).select_from(ServiceEntry).where(
            ServiceEntry.user_id == user_id, ServiceEntry.vehicle_id.in_(vehicle_ids), day >= today,
        )

    candidates = union_all(
        reminders, services(ServiceEntry.date, 1), services(ServiceEntry.next_due_date, 2).where(unclaimed_followup()),
    ).subquery()
    c = candidates.c
    rank = func.row_number().over(partition_by=c.vehicle_id, order_by=(c.day, c.priority, c.id))
    ranked = db.select(c.vehicle_id, c.day, c.priority, c.id, c.title, rank.label('position')).subquery()
    first = db.select(ranked).where(ranked.c.position == 1)

    empty = dict(next_service=None, next_service_days=None, next_service_title=None)
    if include_ref:
        empty['next_service_ref'] = None
    result = {vid: empty.copy() for vid in vehicle_ids}
    for row in db.session.execute(first):
        # Reminder titles are free text. Humanize service tokens only, leaving
        # a missing label to the client's localized fallback.
        title = row.title.replace('_', ' ') if row.priority and row.title else row.title
        result[row.vehicle_id] = dict(next_service=row.day.isoformat(),
                                      next_service_days=(row.day - today).days,
                                      next_service_title=title)
        if include_ref:
            # A service entry and a reminder can have the same ID and label.
            source = ('reminder', 'service', 'next_due')[row.priority]
            result[row.vehicle_id]['next_service_ref'] = f'{source}:{row.id}'
    return result


def garage_recommendations(user_id, today):
    """One small row per active vehicle, including vehicles with no alerts."""
    cars = db.session.execute(
        db.select(Vehicle.id, Vehicle.name, Vehicle.distance_unit)
        .where(Vehicle.user_id == user_id, Vehicle.archived.is_(False))
        .order_by(Vehicle.display_order, Vehicle.created_at.desc(), Vehicle.id)
    ).all()
    if not cars:
        return []

    ids = [car.id for car in cars]
    services = next_services(user_id, ids, today, include_ref=True)
    consumption = weighted_efficiency_by_vehicle(user_id, ids)
    taxes, policies = upcoming_expiries(user_id, ids, today, EXPIRY_DAYS)
    return [{
        'id': car.id,
        'name': car.name,
        'distance_unit': car.distance_unit,
        **services[car.id],
        'avg_consumption': consumption.get(car.id) or None,
        'fuel_economy_unit': 'L/100km',
        'tax_due_date': taxes.get(car.id),
        'insurance_expiry': policies.get(car.id),
    } for car in cars]
