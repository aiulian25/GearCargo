"""Keep review evidence with the original expense and retire ambiguous measurements."""
from alembic import op
import sqlalchemy as sa


revision = 'f05d_electric_review'
down_revision = 'f05b_charging'
branch_labels = None
depends_on = None


def _locations(allowed):
    with op.batch_alter_table('charging_entries') as batch:
        batch.drop_constraint('ck_charging_location', type_='check')
        batch.create_check_constraint('ck_charging_location', f'location_type IN ({allowed})')


def upgrade():
    from migrations.f05d_measurements import reset_pending
    op.create_table(
        'electric_reviews',
        sa.Column('id', sa.Integer(), sa.ForeignKey('entries.id', ondelete='CASCADE'), primary_key=True),
        sa.Column('original', sa.JSON(), nullable=False),
        sa.Column('events', sa.JSON(), nullable=False),
        sa.Column('revision', sa.BigInteger()),
    )
    _locations("'home','public','unknown'")
    reset_pending(op.get_bind())


def downgrade():
    connection = op.get_bind()
    if (connection.execute(sa.text('SELECT 1 FROM electric_reviews LIMIT 1')).first() or
            connection.execute(sa.text("SELECT 1 FROM charging_entries WHERE location_type='unknown' LIMIT 1")).first()):
        raise RuntimeError('Preserve review history and restore the pre-upgrade backup before rollback.')
    _locations("'home','public'")
    op.drop_table('electric_reviews')
