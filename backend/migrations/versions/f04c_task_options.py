"""Keep estimates and optional due-date delivery state on their task."""
from alembic import op
import sqlalchemy as sa


revision = 'f04c_task_options'
down_revision = 'f04b_inspection_tasks'
branch_labels = None
depends_on = None


def upgrade():
    # Inline checks let SQLite alter the existing table. A batch rebuild could
    # trigger ON DELETE SET NULL on inspections, appointments and successors.
    op.add_column('todos', sa.Column('estimate_amount', sa.Numeric(12, 2)))
    op.add_column('todos', sa.Column('estimate_currency', sa.String(3), sa.CheckConstraint(
        '(estimate_amount IS NULL AND estimate_currency IS NULL) OR '
        '(estimate_amount IS NOT NULL AND estimate_amount >= 0 AND estimate_currency IS NOT NULL)',
        name='ck_todos_estimate')))
    op.add_column('todos', sa.Column('reminder_enabled', sa.Boolean(), sa.CheckConstraint(
        'NOT reminder_enabled OR due_date IS NOT NULL', name='ck_todos_reminder_date'),
        nullable=False, server_default=sa.false()))
    op.add_column('todos', sa.Column('notification_state', sa.JSON(none_as_null=True)))


def downgrade():
    if op.get_bind().execute(sa.text(
            'SELECT 1 FROM todos WHERE estimate_amount IS NOT NULL OR reminder_enabled '
            'OR notification_state IS NOT NULL LIMIT 1')).first():
        raise RuntimeError('Preserve the current data and restore the pre-task-options backup before rollback.')
    for name in ('notification_state', 'reminder_enabled', 'estimate_currency', 'estimate_amount'):
        op.drop_column('todos', name)
