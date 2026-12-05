"""Remove security questions: the questions and answer hashes people stored are erased.

Recovery by security questions gave a password-reset token to anyone who guessed an account's answers, and no
screen of the app ever used it. Passwords are recovered by e-mail link; without mail an administrator resets them.
"""
from alembic import op
import sqlalchemy as sa

revision = 'remove_security_questions'
down_revision = 'lift_automatic_device_blocks'
branch_labels = None
depends_on = None

DROPPED_COLUMNS = ('security_questions', 'security_questions_set_at')


def upgrade():
    with op.batch_alter_table('users') as batch_op:
        for column in DROPPED_COLUMNS:
            batch_op.drop_column(column)


def downgrade():
    """Restore the empty columns the previous release expects. The erased answers do not come back."""
    with op.batch_alter_table('users') as batch_op:
        batch_op.add_column(sa.Column('security_questions', sa.JSON()))
        batch_op.add_column(sa.Column('security_questions_set_at', sa.DateTime()))
