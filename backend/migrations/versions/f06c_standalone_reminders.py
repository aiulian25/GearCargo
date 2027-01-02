"""Let a reminder have no vehicle on a migrated database, as the model and the API allow (FIX-046)."""
from alembic import op
import sqlalchemy as sa


revision = 'f06c_standalone_reminders'
down_revision = 'f06b_alerts_paused'
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table('reminders') as batch:
        batch.alter_column('vehicle_id', existing_type=sa.Integer(), nullable=True)


def downgrade():
    # The earlier schema cannot hold a reminder without a vehicle. Never delete or reassign one.
    if op.get_bind().execute(sa.text('SELECT 1 FROM reminders WHERE vehicle_id IS NULL LIMIT 1')).first():
        raise RuntimeError('Reminders without a vehicle exist. Preserve the current database and restore the '
                           'backup taken before this upgrade instead of downgrading.')
    with op.batch_alter_table('reminders') as batch:
        batch.alter_column('vehicle_id', existing_type=sa.Integer(), nullable=False)
