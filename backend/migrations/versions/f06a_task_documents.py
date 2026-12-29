"""Give reminder and to-do documents their own parent links (FIX-001)."""
from alembic import op
import sqlalchemy as sa


revision = 'f06a_task_documents'
down_revision = 'f05g_electric_odometer'
branch_labels = None
depends_on = None

SINGLE_PARENT_RULE = ('(entry_id IS NULL OR reminder_id IS NULL) AND (entry_id IS NULL OR todo_id IS NULL) '
                      'AND (reminder_id IS NULL OR todo_id IS NULL)')


def upgrade():
    # Existing documents keep their links. A task ID that an older release
    # stored as an expense ID cannot be told apart from a real receipt.
    with op.batch_alter_table('attachments') as batch:
        batch.add_column(sa.Column('reminder_id', sa.Integer(), nullable=True))
        batch.add_column(sa.Column('todo_id', sa.Integer(), nullable=True))
        batch.create_foreign_key('fk_attachments_reminder', 'reminders', ['reminder_id'], ['id'])
        batch.create_foreign_key('fk_attachments_todo', 'todos', ['todo_id'], ['id'])
        batch.create_index('ix_attachments_reminder_id', ['reminder_id'])
        batch.create_index('ix_attachments_todo_id', ['todo_id'])
        batch.create_check_constraint('ck_attachments_single_parent', SINGLE_PARENT_RULE)


def downgrade():
    if op.get_bind().execute(sa.text(
            'SELECT 1 FROM attachments WHERE reminder_id IS NOT NULL OR todo_id IS NOT NULL LIMIT 1')).first():
        raise RuntimeError('Preserve task documents and restore the pre-upgrade backup before rollback.')
    with op.batch_alter_table('attachments') as batch:
        batch.drop_constraint('ck_attachments_single_parent', type_='check')
        batch.drop_index('ix_attachments_todo_id')
        batch.drop_index('ix_attachments_reminder_id')
        batch.drop_constraint('fk_attachments_todo', type_='foreignkey')
        batch.drop_constraint('fk_attachments_reminder', type_='foreignkey')
        batch.drop_column('todo_id')
        batch.drop_column('reminder_id')
