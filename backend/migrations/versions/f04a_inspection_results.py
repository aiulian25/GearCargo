"""Keep vehicle inspection outcomes separate from account checklist progress."""
from alembic import op
import sqlalchemy as sa


revision = 'f04a_inspection_results'
down_revision = 'f03d_maintenance_reminders'
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        'inspection_results',
        sa.Column('id', sa.Integer(), primary_key=True),
        sa.Column('user_id', sa.Integer(), sa.ForeignKey('users.id'), nullable=False),
        sa.Column('vehicle_id', sa.Integer(), sa.ForeignKey('vehicles.id'), nullable=False),
        sa.Column('revision', sa.BigInteger(), nullable=False, server_default='1'),
        sa.Column('checklist_id', sa.String(32), nullable=False),
        sa.Column('season_year', sa.Integer(), nullable=False),
        sa.Column('occurrence', sa.Integer(), nullable=False),
        sa.Column('item_id', sa.String(64), nullable=False),
        sa.Column('custom_label', sa.String(80)),
        sa.Column('status', sa.String(12), nullable=False),
        sa.Column('note', sa.String(500)),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.Column('updated_at', sa.DateTime(), nullable=False),
        sa.Column('reset_at', sa.DateTime()),
        sa.UniqueConstraint('vehicle_id', 'checklist_id', 'season_year', 'occurrence', 'item_id',
                            name='uq_inspection_result_item'),
        sa.CheckConstraint('season_year BETWEEN 1899 AND 9999', name='ck_inspection_season'),
        sa.CheckConstraint('occurrence >= 1', name='ck_inspection_occurrence'),
        sa.CheckConstraint("status IN ('passed','failed','unchecked')", name='ck_inspection_status'),
        sa.CheckConstraint("note IS NULL OR (status = 'failed' AND length(note) BETWEEN 1 AND 500)",
                           name='ck_inspection_note'),
    )
    op.create_index('ix_inspection_history', 'inspection_results', ['vehicle_id', 'checklist_id', 'id'])
    op.create_index('ix_inspection_results_user_id', 'inspection_results', ['user_id'])


def downgrade():
    if op.get_bind().execute(sa.text('SELECT 1 FROM inspection_results LIMIT 1')).first():
        raise RuntimeError('Preserve inspection history and restore the pre-upgrade backup before rollback.')
    op.drop_table('inspection_results')
