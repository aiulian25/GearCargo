"""Link at most one task to each saved vehicle inspection result."""
from alembic import op
import sqlalchemy as sa


revision = 'f04b_inspection_tasks'
down_revision = 'f04a_inspection_results'
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table('inspection_results') as batch:
        batch.add_column(sa.Column('todo_id', sa.Integer(), nullable=True))
        batch.add_column(sa.Column('task_linked_at', sa.DateTime(), nullable=True))
        batch.create_foreign_key('fk_inspection_todo', 'todos', ['todo_id'], ['id'], ondelete='SET NULL')
        batch.create_unique_constraint('uq_inspection_todo', ['todo_id'])
        batch.create_check_constraint('ck_inspection_todo_stamp', 'todo_id IS NULL OR task_linked_at IS NOT NULL')


def downgrade():
    # A deleted task still occupies its inspection's single task slot.
    if op.get_bind().execute(sa.text(
            'SELECT 1 FROM inspection_results WHERE task_linked_at IS NOT NULL LIMIT 1')).first():
        raise RuntimeError('Preserve the current data and restore the pre-inspection-task backup before rollback.')
    with op.batch_alter_table('inspection_results') as batch:
        batch.drop_constraint('ck_inspection_todo_stamp', type_='check')
        batch.drop_constraint('uq_inspection_todo', type_='unique')
        batch.drop_constraint('fk_inspection_todo', type_='foreignkey')
        batch.drop_column('task_linked_at')
        batch.drop_column('todo_id')
