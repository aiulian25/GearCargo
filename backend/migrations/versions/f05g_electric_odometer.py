"""Keep separately metered electric distance on plug-in hybrid charging sessions."""
from alembic import op
import sqlalchemy as sa


revision = 'f05g_electric_odometer'
down_revision = 'f05d_electric_review'
branch_labels = None
depends_on = None


def upgrade():
    # Leave earlier readings unknown. Total travel is never evidence of electric travel.
    with op.batch_alter_table('charging_entries') as batch:
        batch.add_column(sa.Column('electric_odometer', sa.Integer(), nullable=True))
        batch.create_check_constraint('ck_charging_electric_odometer', 'electric_odometer BETWEEN 0 AND 2147483647')


def downgrade():
    if op.get_bind().execute(sa.text(
            'SELECT 1 FROM charging_entries WHERE electric_odometer IS NOT NULL LIMIT 1')).first():
        raise RuntimeError('Preserve electric readings and restore the pre-upgrade backup before rollback.')
    with op.batch_alter_table('charging_entries') as batch:
        batch.drop_constraint('ck_charging_electric_odometer', type_='check')
        batch.drop_column('electric_odometer')
