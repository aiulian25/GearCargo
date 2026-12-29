"""Keep charging sessions separate from liquid fills without changing legacy fuel data."""
from alembic import op
import sqlalchemy as sa


revision = 'f05b_charging'
down_revision = 'f04c_task_options'
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        'charging_entries',
        sa.Column('id', sa.Integer(), sa.ForeignKey('entries.id'), primary_key=True),
        sa.Column('energy_kwh', sa.Numeric(10, 3)),
        sa.Column('tariff_per_kwh', sa.Numeric(12, 6)),
        sa.Column('fixed_fee', sa.Numeric(10, 2), nullable=False, server_default='0'),
        sa.Column('billed_total', sa.Numeric(10, 2)),
        sa.Column('cost_basis', sa.String(12), nullable=False),
        sa.Column('energy_basis', sa.String(12), nullable=False),
        sa.Column('measurement_point', sa.String(12), nullable=False),
        sa.Column('location_type', sa.String(12), nullable=False),
        sa.Column('site_name', sa.String(255)),
        sa.Column('charger_type', sa.String(12), nullable=False),
        sa.Column('end_charge_percent', sa.Numeric(5, 2)),
        sa.Column('session_order', sa.Integer()),
        sa.Column('history_complete', sa.Boolean()),
        sa.CheckConstraint(
            "(energy_kwh IS NULL AND energy_basis = 'unknown' AND billed_total IS NOT NULL) OR "
            "(energy_kwh IS NOT NULL AND energy_kwh > 0 AND energy_basis IN ('metered','estimated'))",
            name='ck_charging_energy'),
        sa.CheckConstraint('tariff_per_kwh >= 0', name='ck_charging_tariff'),
        sa.CheckConstraint('fixed_fee >= 0', name='ck_charging_fee'),
        sa.CheckConstraint(
            "(cost_basis = 'billed' AND billed_total IS NOT NULL) OR "
            "(cost_basis = 'calculated' AND billed_total IS NULL AND tariff_per_kwh IS NOT NULL) OR "
            "(cost_basis = 'unknown' AND billed_total IS NULL AND tariff_per_kwh IS NULL)",
            name='ck_charging_cost'),
        sa.CheckConstraint(
            "measurement_point = 'unknown' OR "
            "(energy_basis = 'metered' AND measurement_point IN ('supply','charger'))",
            name='ck_charging_point'),
        sa.CheckConstraint("location_type IN ('home','public')", name='ck_charging_location'),
        sa.CheckConstraint("charger_type IN ('ac','dc','unknown')", name='ck_charging_charger'),
        sa.CheckConstraint('end_charge_percent BETWEEN 0 AND 100', name='ck_charging_percent'),
        sa.CheckConstraint('session_order >= 1', name='ck_charging_order'),
    )


def downgrade():
    # Old readers cannot load a surviving 'charging' discriminator, even if a
    # damaged installation lost the corresponding subtype row.
    connection = op.get_bind()
    if (connection.execute(sa.text('SELECT 1 FROM charging_entries LIMIT 1')).first() or
            connection.execute(sa.text("SELECT 1 FROM entries WHERE type = 'charging' LIMIT 1")).first()):
        raise RuntimeError('Preserve charging history and restore the pre-upgrade backup before rollback.')
    op.drop_table('charging_entries')
