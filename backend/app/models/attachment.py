"""
GearCargo - Attachment Model
"""

from datetime import datetime
from itertools import combinations
from app.utils.timeutils import utc_naive_now, isoformat_utc
from app import db
from app.utils.revisions import next_revision


# The columns that name a document's parent record. A policy points back to its document instead.
PARENT_FIELDS = ('entry_id', 'reminder_id', 'todo_id')
TASK_PARENTS = {'reminder': 'reminder_id', 'todo': 'todo_id'}
SINGLE_PARENT_RULE = ' AND '.join(f'({first} IS NULL OR {second} IS NULL)' for first, second in combinations(PARENT_FIELDS, 2))


class Attachment(db.Model):
    """An unbound upload, vehicle document, or receipt owned with its parent.

    Entry-linked receipts have the entry's owner and vehicle. Policy documents
    have the policy's owner and vehicle. A reminder's or to-do's document has
    the task's owner and vehicle, in its own column: the three ID spaces are
    independent, so a task ID is never read as an expense ID.
    attachment_consistency enforces this across ORM writes and parent moves
    before commit; no legacy links are guessed.
    """
    
    __tablename__ = 'attachments'
    __table_args__ = (db.CheckConstraint(SINGLE_PARENT_RULE, name='ck_attachments_single_parent'),)
    
    id = db.Column(db.Integer, primary_key=True)
    revision = db.Column(db.BigInteger, nullable=False, default=1, server_default="1")
    __mapper_args__ = {"version_id_col": revision, "version_id_generator": next_revision}
    
    # File info
    filename = db.Column(db.String(255), nullable=False)
    original_filename = db.Column(db.String(255))
    filepath = db.Column(db.String(500), nullable=False)
    file_type = db.Column(db.String(50))  # MIME type
    file_size = db.Column(db.Integer)  # Bytes
    
    # Metadata
    description = db.Column(db.Text)
    category = db.Column(db.String(50))  # receipt, document, photo, manual, etc.
    tags = db.Column(db.JSON)
    
    # OCR
    ocr_text = db.Column(db.Text)
    ocr_processed = db.Column(db.Boolean, default=False)
    # NULL means legacy/unadmitted work; completed legacy text is never replayed.
    ocr_state = db.Column(db.String(16), index=True)
    ocr_attempts = db.Column(db.Integer, nullable=False, default=0, server_default='0')
    ocr_generation = db.Column(db.Integer, nullable=False, default=0, server_default='0')
    ocr_owner = db.Column(db.String(36))
    ocr_lease_until = db.Column(db.DateTime)
    ocr_next_attempt_at = db.Column(db.DateTime)
    ocr_error = db.Column(db.String(40))
    vin_extracted = db.Column(db.String(17))  # If VIN found in document
    
    # Expiry tracking
    expires_at = db.Column(db.Date)
    expiry_notified = db.Column(db.Boolean, default=False)
    
    # Associations
    entry_id = db.Column(db.Integer, db.ForeignKey('entries.id'), index=True)
    reminder_id = db.Column(db.Integer, db.ForeignKey('reminders.id', name='fk_attachments_reminder'), index=True)
    todo_id = db.Column(db.Integer, db.ForeignKey('todos.id', name='fk_attachments_todo'), index=True)
    vehicle_id = db.Column(db.Integer, db.ForeignKey('vehicles.id'), index=True)
    user_id = db.Column(db.Integer, db.ForeignKey('users.id'), nullable=False, index=True)
    
    # Timestamps
    created_at = db.Column(db.DateTime, default=utc_naive_now)
    updated_at = db.Column(db.DateTime, default=utc_naive_now, onupdate=utc_naive_now)
    
    def __repr__(self):
        return f'<Attachment {self.filename}>'
    
    @property
    def is_image(self):
        """Check if attachment is an image."""
        return self.file_type and self.file_type.startswith('image/')
    
    @property
    def is_pdf(self):
        """Check if attachment is a PDF."""
        return self.file_type == 'application/pdf'

    @property
    def task_parent(self):
        """(kind, id) of the reminder or to-do this document belongs to, or None."""
        for kind, field in TASK_PARENTS.items():
            if getattr(self, field) is not None:
                return kind, getattr(self, field)
        return None

    @property
    def has_parent_record(self):
        return any(getattr(self, field) is not None for field in PARENT_FIELDS)

    @property
    def is_receipt_candidate(self):
        """The caller also checks vehicle eligibility and reverse policy links."""
        return (not self.has_parent_record and self.vehicle_id is not None
                and self.category in (None, 'document', 'receipt', 'invoice', 'other')
                and (self.is_image or self.is_pdf))

    @property
    def is_insurance_candidate(self):
        """Policy documents may also carry an insurance-only label."""
        return self.is_receipt_candidate or (
            not self.has_parent_record and self.vehicle_id is not None
            and self.category in ('insurance', 'insurance_document')
            and (self.is_image or self.is_pdf))
    
    @property
    def file_size_human(self):
        """Return human-readable file size.

        R4-01: formats a LOCAL copy. The previous body divided ``self.file_size``
        — the mapped column — in place, so every read (to_dict, the backup
        export, the documents list) shrank the stored value and the next commit
        persisted it. Mirrors ``Backup.file_size_human``.
        """
        if not self.file_size:
            return '0 B'

        size = float(self.file_size)
        for unit in ['B', 'KB', 'MB', 'GB']:
            if size < 1024:
                return f"{size:.1f} {unit}"
            size /= 1024
        return f"{size:.1f} TB"
    
    def to_dict(self):
        """Convert to dictionary."""
        return {
            'id': self.id,
            'revision': self.revision,
            'filename': self.filename,
            'original_filename': self.original_filename,
            'file_type': self.file_type,
            'file_size': self.file_size,
            'file_size_human': self.file_size_human,
            'description': self.description,
            'category': self.category,
            'tags': self.tags,
            'is_image': self.is_image,
            'is_pdf': self.is_pdf,
            'ocr_processed': self.ocr_processed,
            **self.ocr_status(),
            'has_text': bool(self.ocr_text and self.ocr_text.strip()),
            'expires_at': self.expires_at.isoformat() if self.expires_at else None,
            'entry_id': self.entry_id,
            'reminder_id': self.reminder_id,
            'todo_id': self.todo_id,
            'vehicle_id': self.vehicle_id,
            'created_at': isoformat_utc(self.created_at) if self.created_at else None,
            # URLs for viewing/downloading
            'url': f'/api/attachments/{self.id}/view',
            'download_url': f'/api/attachments/{self.id}/download',
            'view_url': f'/api/attachments/{self.id}/view',
        }

    def ocr_status(self):
        state = self.ocr_state or ('done' if self.ocr_processed else 'pending')
        return {'ocr_state': state, 'ocr_attempts': self.ocr_attempts or 0,
                'ocr_error': self.ocr_error,
                'ocr_next_attempt_at': isoformat_utc(self.ocr_next_attempt_at) if self.ocr_next_attempt_at else None}


class OcrSlot(db.Model):
    """Three fixed coordination rows: admission (0) and processing slots (1/2)."""
    __tablename__ = 'ocr_slots'
    id = db.Column(db.Integer, primary_key=True)
    revision = db.Column(db.BigInteger, nullable=False, default=0)
    owner = db.Column(db.String(36))
    # Operational identity, deliberately not an FK: deletion must never wait for OCR.
    attachment_id = db.Column(db.Integer)
    lease_until = db.Column(db.DateTime)
    last_seen_at = db.Column(db.DateTime)
    # Only queue consumers write this; synchronous web decoders do not.
    consumer_seen_at = db.Column(db.DateTime)
