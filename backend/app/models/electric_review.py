"""Read-only evidence attached to one expense, independent of its current subtype."""
from sqlalchemy import event

from app import db
from app.models.entry import Entry


class ElectricReview(db.Model):
    __tablename__ = 'electric_reviews'

    entry_id = db.Column('id', db.Integer, db.ForeignKey('entries.id', ondelete='CASCADE'), primary_key=True)
    original = db.Column(db.JSON, nullable=False)
    events = db.Column(db.JSON, nullable=False)
    # Null after an undo or when restoring an already superseded decision.
    revision = db.Column(db.BigInteger)

    @property
    def status(self):
        action = self.events[-1]['action']
        return 'pending' if action == 'undo' else action


# Some SQLite installations don't enforce ON DELETE CASCADE.
@event.listens_for(Entry, 'after_delete', propagate=True)
def _remove_review(mapper, connection, entry):
    if connection.dialect.name == 'sqlite' and entry.type in ('charging', 'fuel'):
        connection.execute(ElectricReview.__table__.delete().where(ElectricReview.entry_id == entry.id))
