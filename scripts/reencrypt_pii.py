#!/usr/bin/env python3
"""
GearCargo - Encryption Key Rotation / Re-encryption Script (S06)

Re-encrypts every at-rest encrypted PII field under the CURRENT primary
ENCRYPTION_KEY, using the versioned/rotatable scheme in app/utils/encryption.py.

Encrypted fields handled:
  users.two_factor_secret
  users.email_otp_secret
  users.notification_email
  users.calendar_password   (CalDAV credential)
  backup_schedules.backup_passphrase_encrypted
  scheduled_effects.payload   (what a queued e-mail, push or backup delivery will send)

USE CASES
---------
1) Rotate the encryption key (compromise / scheduled rotation):
     a. Generate a new key:  python -c "import secrets; print(secrets.token_hex(32))"
     b. Deploy with:  ENCRYPTION_KEY=<new>  ENCRYPTION_KEYS_OLD=<old>
        (the app keeps decrypting old data with <old> while writing new data
         under <new> — zero downtime).
     c. Run this script:  python scripts/reencrypt_pii.py --execute
     d. Once it says "Done" and exits 0, remove ENCRYPTION_KEYS_OLD and redeploy.
        It exits 2 ("NOT COMPLETE") while any value, queued deliveries included,
        still needs the old key: keep ENCRYPTION_KEYS_OLD and run it again.

2) Upgrade pre-S06 ciphertext (single-SHA-256, unprefixed) to the v2 HKDF scheme
   in bulk instead of waiting for each value to be rewritten:
     python scripts/reencrypt_pii.py --execute

Runs INSIDE the backend container (needs the app importable and DB reachable):
     docker compose exec gearcargo python scripts/reencrypt_pii.py --execute

Default is a safe DRY RUN; pass --execute to write changes. Neither runs while a
restore is running or awaits recovery (exit code 3).
"""

import argparse
import os
import sys

# Allow running from the repo root or the scripts/ dir.
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'backend'))

USER_FIELDS = (
    'two_factor_secret',
    'email_otp_secret',
    'notification_email',
    'calendar_password',
)
SCHEDULE_FIELDS = ('backup_passphrase_encrypted',)
# What a queued e-mail, push or backup delivery will send; it is read again when the delivery
# runs or is retried, and by backup retention (FIX-124). A generation receipt has none.
DELIVERY_FIELDS = ('payload',)
OLD_KEYS_SETTING = 'ENCRYPTION_KEYS_OLD'
INCOMPLETE_EXIT_CODE = 2

REWRITTEN = 'rewritten'
CHANGED_MEANWHILE = 'changed meanwhile'
UNDECRYPTABLE = 'undecryptable'
WORTH_REPORTING = {
    UNDECRYPTABLE: 'could not decrypt (check ENCRYPTION_KEYS_OLD) — skipped',
    CHANGED_MEANWHILE: 'changed by its owner during the run — left as saved',
}


def rotate_value(session, table, field, row_id, stored, execute):
    """Re-encrypt one stored value under the primary key. Returns what happened to it.

    The write is conditional on the value still being the one that was read (FIX-123). The app
    stays online during a rotation, and a value its owner replaced or cleared in the meantime is
    already written with the primary key: putting the re-encrypted old one over it would undo a
    change the owner was told had been saved.
    """
    from sqlalchemy import update

    from app.utils.encryption import decrypt_field, encrypt_field

    plaintext = decrypt_field(stored)
    if not plaintext:
        # Not decryptable with the primary or any ENCRYPTION_KEYS_OLD key. Could be true plaintext
        # (very old CalDAV), left for migration on its next save, or a wrong or missing old key.
        return UNDECRYPTABLE
    if not execute:
        return REWRITTEN
    # Every decryptable value is rewritten: which key a token used cannot be told without trying,
    # and Fernet randomises the IV, so the ciphertext changes every time.
    column = table.c[field]
    written = session.execute(update(table).where(table.c.id == row_id, column == stored)
                              .values({field: encrypt_field(plaintext)})).rowcount
    return REWRITTEN if written else CHANGED_MEANWHILE


def rotate_table(session, table, fields, execute, batch):
    """Rotate every stored value of `fields` in `table`. Returns {outcome: count} and the rows touched."""
    from sqlalchemy import select

    outcomes = {REWRITTEN: 0, CHANGED_MEANWHILE: 0, UNDECRYPTABLE: 0}
    rows_rewritten = 0
    rows = session.execute(select(table.c.id, *(table.c[field] for field in fields)).order_by(table.c.id)).all()
    session.commit()  # End the read: the conditional writes below must see what others have saved since.
    for position, (row_id, *stored_values) in enumerate(rows, start=1):
        row_results = []
        for field, stored in zip(fields, stored_values):
            if not stored:
                continue
            result = rotate_value(session, table, field, row_id, stored, execute)
            outcomes[result] += 1
            row_results.append(result)
            if result in WORTH_REPORTING:
                print(f'  ! {table.name} id={row_id} field={field}: {WORTH_REPORTING[result]}')
        rows_rewritten += REWRITTEN in row_results
        if execute and position % batch == 0:
            session.commit()
    if execute:
        session.commit()
    return outcomes, rows_rewritten


def main():
    parser = argparse.ArgumentParser(description='Re-encrypt PII under the current ENCRYPTION_KEY.')
    parser.add_argument('--execute', action='store_true',
                        help='Apply changes (default is a dry run).')
    parser.add_argument('--batch', type=int, default=200,
                        help='Commit every N rows (default 200).')
    args = parser.parse_args()

    from app.services.maintenance_cli import run_maintenance
    return run_maintenance(lambda: rotate(args))


def retained_values():
    """Every table and field that keeps a value encrypted with the field key: the one inventory."""
    from app.models import BackupSchedule, ScheduledEffect, User

    return ((User.__table__, USER_FIELDS), (BackupSchedule.__table__, SCHEDULE_FIELDS),
            (ScheduledEffect.__table__, DELIVERY_FIELDS))


def needing_an_old_key(session):
    """How many retained values the primary key alone cannot read, with the old keys set aside."""
    from flask import current_app
    from sqlalchemy import select

    from app.utils.encryption import decrypt_field

    old_keys = current_app.config.get(OLD_KEYS_SETTING)
    current_app.config[OLD_KEYS_SETTING] = ''
    try:
        unreadable = 0
        for table, fields in retained_values():
            for row in session.execute(select(*(table.c[field] for field in fields))):
                unreadable += sum(1 for stored in row if stored and not decrypt_field(stored))
        return unreadable
    finally:
        current_app.config[OLD_KEYS_SETTING] = old_keys
        session.rollback()


def rotate(args):
    from app import db

    print(f"Scanning… ({'EXECUTE' if args.execute else 'DRY RUN'})")
    totals = {REWRITTEN: 0, CHANGED_MEANWHILE: 0, UNDECRYPTABLE: 0}
    rows_rewritten = {}
    for table, fields in retained_values():
        outcomes, rows_rewritten[table.name] = rotate_table(db.session, table, fields, args.execute, args.batch)
        for outcome, count in outcomes.items():
            totals[outcome] += count
    still_old = needing_an_old_key(db.session)

    print("-" * 60)
    print(f"Fields re-encrypted    : {totals[REWRITTEN]}")
    print(f"Users updated          : {rows_rewritten['users']}")
    print(f"Deliveries updated     : {rows_rewritten['scheduled_effects']}")
    print(f"Changed during the run : {totals[CHANGED_MEANWHILE]}")
    print(f"Undecryptable (skipped): {totals[UNDECRYPTABLE]}")
    print(f"Unreadable without an old key: {still_old}")
    if not args.execute:
        print("\nDRY RUN — no changes written. Re-run with --execute to apply.")
        return 0
    if totals[UNDECRYPTABLE] or still_old:
        print("\nNOT COMPLETE: some values cannot be read with the current key alone. Keep ENCRYPTION_KEYS_OLD. "
              "If you are rotating, make sure the OLD key is in ENCRYPTION_KEYS_OLD and run this again.")
        return INCOMPLETE_EXIT_CODE
    if totals[CHANGED_MEANWHILE]:
        print("\nNOT COMPLETE: values changed during the run were saved with the current key by the app itself. "
              "Run once more to confirm nothing is left before removing ENCRYPTION_KEYS_OLD.")
        return INCOMPLETE_EXIT_CODE
    print("\nDone: every retained value, queued deliveries included, was read back with the current key alone. "
          "If you were rotating, you can now remove ENCRYPTION_KEYS_OLD.")
    return 0


if __name__ == '__main__':
    sys.exit(main())
