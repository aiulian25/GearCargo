"""Retain the selected service occurrence and allow distance-only reminders."""
from alembic import op
import sqlalchemy as sa


revision = 'f03d_maintenance_reminders'
down_revision = 'remember_two_factor_step'
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table('reminders') as batch:
        batch.add_column(sa.Column('maintenance_component', sa.String(32), nullable=True))
        batch.add_column(sa.Column('maintenance_service_id', sa.Integer(), nullable=True))
        batch.add_column(sa.Column('maintenance_basis', sa.JSON(none_as_null=True), nullable=True))
        batch.create_index('ix_reminders_maintenance_service_id', ['maintenance_service_id'])
        batch.create_foreign_key('fk_reminders_maintenance_service', 'service_entries',
                                 ['maintenance_service_id'], ['id'], ondelete='SET NULL')
        batch.alter_column('due_date', existing_type=sa.Date(), nullable=True)
        batch.create_check_constraint('ck_reminders_due_trigger',
            'due_date IS NOT NULL OR (maintenance_component IS NOT NULL AND due_mileage IS NOT NULL)')


def downgrade():
    # The previous version cannot represent distance-only dates, protected
    # choices or the originating occurrence. Never silently discard them.
    if op.get_bind().execute(sa.text("""
        SELECT 1 FROM reminders WHERE due_date IS NULL OR maintenance_component IS NOT NULL
        OR maintenance_service_id IS NOT NULL OR maintenance_basis IS NOT NULL LIMIT 1
    """)).first():
        raise RuntimeError('Preserve the current database and restore the pre-maintenance-reminder backup before rollback.')
    with op.batch_alter_table('reminders') as batch:
        batch.drop_constraint('ck_reminders_due_trigger', type_='check')
        batch.alter_column('due_date', existing_type=sa.Date(), nullable=False)
        batch.drop_constraint('fk_reminders_maintenance_service', type_='foreignkey')
        batch.drop_index('ix_reminders_maintenance_service_id')
        batch.drop_column('maintenance_basis')
        batch.drop_column('maintenance_service_id')
        batch.drop_column('maintenance_component')
