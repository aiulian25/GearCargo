"""Lift the device blocks that failed sign-ins created.

A device block is keyed on the User-Agent, which every user of the same browser release sends, so failed
sign-ins by anyone locked all of them out. Sign-ins no longer create these blocks. The active ones are lifted
here, including those that releases before automatic blocks expired left in place for good. Blocks an
administrator set stay.
"""
from datetime import datetime, timezone

import sqlalchemy as sa
from alembic import op

revision = 'lift_automatic_device_blocks'
down_revision = 'remove_ai_features'
branch_labels = None
depends_on = None

AUTOMATIC = 'auto'
LIFT_REASON = 'Lifted on upgrade: failed sign-ins no longer block a browser'


def upgrade():
    op.execute(sa.text(
        'UPDATE blocked_devices SET is_active = false, unblocked_at = :lifted_at, unblock_reason = :reason '
        'WHERE is_active = true AND block_type = :automatic'
    ).bindparams(lifted_at=datetime.now(timezone.utc).replace(tzinfo=None), reason=LIFT_REASON, automatic=AUTOMATIC))


def downgrade():
    # The lifted blocks stay lifted: they refused people who had done nothing wrong.
    pass
