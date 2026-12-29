"""One charging session and its single, possibly unpriced, expense."""
from sqlalchemy import event, null

from app import db
from app.models.entry import Entry


class ChargingEntry(Entry):
    __tablename__ = 'charging_entries'
    __mapper_args__ = {'polymorphic_identity': 'charging'}

    id = db.Column(db.Integer, db.ForeignKey('entries.id'), primary_key=True)
    energy_kwh = db.Column(db.Numeric(10, 3))
    tariff_per_kwh = db.Column(db.Numeric(12, 6))
    fixed_fee = db.Column(db.Numeric(10, 2), nullable=False, default=0, server_default='0')
    billed_total = db.Column(db.Numeric(10, 2))
    cost_basis = db.Column(db.String(12), nullable=False)
    energy_basis = db.Column(db.String(12), nullable=False)
    measurement_point = db.Column(db.String(12), nullable=False, default='unknown')
    location_type = db.Column(db.String(12), nullable=False)
    site_name = db.Column(db.String(255))
    charger_type = db.Column(db.String(12), nullable=False, default='unknown')
    end_charge_percent = db.Column(db.Numeric(5, 2))
    electric_odometer = db.Column(db.Integer)
    session_order = db.Column(db.Integer)
    history_complete = db.Column(db.Boolean)

    __table_args__ = (
        db.CheckConstraint(
            "(energy_kwh IS NULL AND energy_basis = 'unknown' AND billed_total IS NOT NULL) OR "
            "(energy_kwh IS NOT NULL AND energy_kwh > 0 AND energy_basis IN ('metered','estimated'))",
            name='ck_charging_energy'),
        db.CheckConstraint('tariff_per_kwh >= 0', name='ck_charging_tariff'),
        db.CheckConstraint('fixed_fee >= 0', name='ck_charging_fee'),
        db.CheckConstraint(
            "(cost_basis = 'billed' AND billed_total IS NOT NULL) OR "
            "(cost_basis = 'calculated' AND billed_total IS NULL AND tariff_per_kwh IS NOT NULL) OR "
            "(cost_basis = 'unknown' AND billed_total IS NULL AND tariff_per_kwh IS NULL)",
            name='ck_charging_cost'),
        db.CheckConstraint(
            "measurement_point = 'unknown' OR "
            "(energy_basis = 'metered' AND measurement_point IN ('supply','charger'))",
            name='ck_charging_point'),
        db.CheckConstraint("location_type IN ('home','public','unknown')", name='ck_charging_location'),
        db.CheckConstraint("charger_type IN ('ac','dc','unknown')", name='ck_charging_charger'),
        db.CheckConstraint('end_charge_percent BETWEEN 0 AND 100', name='ck_charging_percent'),
        db.CheckConstraint('electric_odometer BETWEEN 0 AND 2147483647', name='ck_charging_electric_odometer'),
        db.CheckConstraint('session_order >= 1', name='ck_charging_order'),
    )

    def to_dict(self, **kwargs):
        data = super().to_dict(**kwargs)
        for field in ('energy_kwh', 'tariff_per_kwh', 'fixed_fee', 'billed_total', 'amount', 'end_charge_percent'):
            value = getattr(self, field)
            scale = getattr(type(self), field).type.scale
            # A sub-cent credit rounds to zero. SQL drops the sign of zero,
            # so normalize it in the original mutation receipt as well.
            data[field] = format(value, f'z.{scale}f') if value is not None else None
        data['cost'] = data['amount']
        data.update({name: getattr(self, name) for name in (
            'energy_basis', 'cost_basis', 'measurement_point', 'location_type', 'site_name',
            'charger_type', 'electric_odometer', 'session_order', 'history_complete',
        )})
        return data


@event.listens_for(ChargingEntry, 'before_insert')
def _preserve_unknown_price(mapper, connection, entry):
    # Entry defaults to zero on insert. A missing tariff must not imply a free session.
    if entry.amount is None:
        entry.amount = null()
