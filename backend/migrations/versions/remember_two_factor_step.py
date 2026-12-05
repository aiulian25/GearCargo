"""Remember the 30-second step of the last accepted one-time code, so each code works once.

A code used to be accepted again and again within its validity window (about 90 seconds). Existing accounts
start without a step: their next code is accepted and recorded.
"""
from alembic import op
import sqlalchemy as sa

revision = 'remember_two_factor_step'
down_revision = 'remove_security_questions'
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table('users') as batch_op:
        batch_op.add_column(sa.Column('two_factor_last_step', sa.Integer()))


def downgrade():
    with op.batch_alter_table('users') as batch_op:
        batch_op.drop_column('two_factor_last_step')
