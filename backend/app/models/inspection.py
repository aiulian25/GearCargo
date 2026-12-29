"""Vehicle inspection results, independent of legacy account checklist ticks."""
from app import db
from app.utils.revisions import next_revision
from app.utils.timeutils import utc_naive_now


VALID_STATUSES = frozenset(('passed', 'failed', 'unchecked'))


class InspectionResult(db.Model):
    __tablename__ = 'inspection_results'
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id'), nullable=False, index=True)
    vehicle_id = db.Column(db.Integer, db.ForeignKey('vehicles.id'), nullable=False)
    revision = db.Column(db.BigInteger, nullable=False, default=1, server_default='1')
    __mapper_args__ = {'version_id_col': revision, 'version_id_generator': next_revision}

    checklist_id = db.Column(db.String(32), nullable=False)
    season_year = db.Column(db.Integer, nullable=False)
    occurrence = db.Column(db.Integer, nullable=False)
    item_id = db.Column(db.String(64), nullable=False)
    # Snapshot the owner's wording even if they later remove the item.
    custom_label = db.Column(db.String(80))
    status = db.Column(db.String(12), nullable=False)
    note = db.Column(db.String(500))
    created_at = db.Column(db.DateTime, nullable=False, default=utc_naive_now)
    updated_at = db.Column(db.DateTime, nullable=False, default=utc_naive_now, onupdate=utc_naive_now)
    reset_at = db.Column(db.DateTime)

    # Deletion clears only the pointer. A timestamp with no task means the
    # owner already created and deleted this occurrence's one follow-up.
    todo_id = db.Column(db.Integer, db.ForeignKey('todos.id', name='fk_inspection_todo', ondelete='SET NULL'))
    task_linked_at = db.Column(db.DateTime)

    __table_args__ = (
        db.UniqueConstraint('todo_id', name='uq_inspection_todo'),
        db.CheckConstraint('todo_id IS NULL OR task_linked_at IS NOT NULL', name='ck_inspection_todo_stamp'),
        db.Index('ix_inspection_history', 'vehicle_id', 'checklist_id', 'id'),
        db.UniqueConstraint('vehicle_id', 'checklist_id', 'season_year', 'occurrence', 'item_id',
                            name='uq_inspection_result_item'),
        db.CheckConstraint('season_year BETWEEN 1899 AND 9999', name='ck_inspection_season'),
        db.CheckConstraint('occurrence >= 1', name='ck_inspection_occurrence'),
        db.CheckConstraint("status IN ('passed','failed','unchecked')", name='ck_inspection_status'),
        db.CheckConstraint("note IS NULL OR (status = 'failed' AND length(note) BETWEEN 1 AND 500)",
                           name='ck_inspection_note'),
    )
