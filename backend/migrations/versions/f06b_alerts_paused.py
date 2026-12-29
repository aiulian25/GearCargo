"""Separate "pause all alerts" from the e-mail switch (FIX-011)."""
from alembic import op
import sqlalchemy as sa


revision = 'f06b_alerts_paused'
down_revision = 'f06a_task_documents'
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table('users') as batch:
        batch.add_column(sa.Column('alerts_paused', sa.Boolean(), nullable=False, server_default=sa.false()))
    # Until now the e-mail switch also stopped push. An account that had it off
    # stays quiet on both channels until its owner resumes alerts.
    op.execute(sa.text('UPDATE users SET alerts_paused = :paused WHERE notifications_enabled = :off')
               .bindparams(paused=True, off=False))


def downgrade():
    # The earlier release reads the e-mail switch as the master switch again.
    op.execute(sa.text('UPDATE users SET notifications_enabled = :off WHERE alerts_paused = :paused')
               .bindparams(paused=True, off=False))
    with op.batch_alter_table('users') as batch:
        batch.drop_column('alerts_paused')
