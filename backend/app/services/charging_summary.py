"""Information accompanying charging totals. Fees never enter the ledger twice."""
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal

from app import db
from app.models import ChargingEntry, Entry, Vehicle
from app.services import expense_ledger


@dataclass
class ChargingSummary:
    """Keep the actual metering point and original fee currency until display."""
    metered: dict[str, Decimal] = field(default_factory=lambda: defaultdict(Decimal))
    estimated: Decimal = Decimal(0)
    unknown: int = 0
    fees: dict[str | None, Decimal] = field(default_factory=lambda: defaultdict(Decimal))

    def add(self, row):
        if row.energy_basis == 'metered':
            self.metered[row.measurement_point] += row.energy_kwh
        elif row.energy_basis == 'estimated':
            self.estimated += row.energy_kwh
        else:
            self.unknown += 1
        if row.fixed_fee:
            self.fees[row.currency] += row.fixed_fee

    def to_dict(self):
        return {
            'metered_kwh': {point: format(kwh, '.3f') for point, kwh in self.metered.items()},
            'estimated_kwh': format(self.estimated, '.3f') if self.estimated else None,
            'unknown_energy_count': self.unknown,
            'fixed_fees': [{'currency': code, 'amount': format(self.fees[code], '.2f')}
                           for code in sorted(self.fees, key=lambda code: code or '')],
        }


def _sessions(vehicle_ids, start, end):
    """One batched projection for already authorized vehicles, capped like the ledger."""
    start = expense_ledger.as_date(start) or date.min
    today = expense_ledger.utc_today()
    end = min(expense_ledger.as_date(end) or today, today)
    if not vehicle_ids or start > end:
        return ()
    c = ChargingEntry.__table__.c
    return (db.session.query(Entry.date, Entry.currency, c.energy_basis, c.measurement_point,
                             c.energy_kwh, c.fixed_fee)
            .select_from(Entry).join(Vehicle, expense_ledger.ENTRY_OWNER)
            .outerjoin(ChargingEntry.__table__, Entry.id == c.id)
            .filter(Entry.vehicle_id.in_(vehicle_ids), Entry.type == 'charging', Entry.date.between(start, end))
            .yield_per(256))


def charging_summary(vehicle_ids, start, end):
    summary = ChargingSummary()
    for row in _sessions(vehicle_ids, start, end):
        summary.add(row)
    return summary.to_dict()


def charging_summaries(vehicle_ids, start, end):
    """Return populated calendar months only. Never combine supply and charger kWh."""
    months = defaultdict(ChargingSummary)
    for row in _sessions(vehicle_ids, start, end):
        months[f'{row.date.year:04d}-{row.date.month:02d}'].add(row)
    return {month: months[month].to_dict() for month in sorted(months)}
