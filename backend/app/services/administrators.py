"""Changes to the set of administrators, one at a time (audit H-1, L-14).

Registration and the configured administrator (ADMIN_EMAIL) decide "no administrator or no account yet,
so this account is the administrator"; demoting, deactivating or deleting an administrator decides
"another active administrator remains". A decision holds only if it and its commit happen under one lock:
otherwise several first registrations all become administrators, or two administrators removing each
other both pass the check and leave none, which reopens public registration.
"""
import hashlib

from sqlalchemy import text

from app import db

ADMINISTRATORS_LOCK = int.from_bytes(hashlib.sha256(b'gearcargo:administrators').digest()[:8], 'big', signed=True)


def lock_administrators():
    """Wait for the instance-wide administrator lock and hold it until this transaction ends.

    Make the decision with queries issued after this call: under PostgreSQL's READ COMMITTED (the engine
    sets no other level) each of them sees what the previous holder committed. Commit or roll back to release.
    """
    if db.engine.dialect.name == 'postgresql':
        db.session.execute(text('SELECT pg_advisory_xact_lock(:key)'), {'key': ADMINISTRATORS_LOCK})
    elif db.engine.dialect.name == 'sqlite':
        connection = db.session.connection()
        if not connection.connection.driver_connection.in_transaction:
            connection.exec_driver_sql('BEGIN IMMEDIATE')
