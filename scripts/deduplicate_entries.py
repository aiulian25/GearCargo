#!/usr/bin/env python3
"""
GearCargo - report expenses that look alike. Read-only.

Lists groups of expenses of one account with the same vehicle, date, amount and type. That is
a place to look, not proof of a duplicate: two tax payments of 55 on one day are two payments.
Since imports record where each record came from (docs/IMPORT_PROVENANCE.md), a repeated import
no longer creates duplicates, and this script no longer deletes anything. It used to delete all
but the lowest id of every such group, across accounts whatever --user-id said, and removed
receipt files before the database change was committed (audit FIX-039).

Usage:
  python deduplicate_entries.py                 # every account
  python deduplicate_entries.py --user-id 7     # one account

Review a group in the application and delete a real duplicate there.

Requires:
  DATABASE_URL env var (e.g. postgresql://user:pass@localhost:5432/dbname)
  or individual: POSTGRES_HOST, POSTGRES_PORT, POSTGRES_DB, POSTGRES_USER, POSTGRES_PASSWORD
"""

import argparse
import os
import sys

WRITES_SUSPENDED_EXIT_CODE = 2
WRITES_SUSPENDED = (
    "This script no longer deletes anything. Equal vehicle, date, amount and type do not make two expenses "
    "one, and its selection ignored --user-id. Run it without --execute for a read-only list, then review "
    "each group in the application."
)
# Expense kinds as import identities name them, by expense type.
IDENTITY_KINDS = ('fuel_entries', 'service_entries', 'repair_entries', 'tax_entries', 'parking_entries',
                  'consumable_entries', 'charging_entries')


def get_db_connection():
    """Connect to PostgreSQL, read-only, using DATABASE_URL or individual env vars."""
    import psycopg2

    database_url = os.environ.get('DATABASE_URL')
    if database_url:
        # Fix for SQLAlchemy-style postgres:// vs postgresql://
        if database_url.startswith('postgres://'):
            database_url = database_url.replace('postgres://', 'postgresql://', 1)
        connection = psycopg2.connect(database_url)
    else:
        connection = psycopg2.connect(
            host=os.environ.get('POSTGRES_HOST', 'localhost'), port=os.environ.get('POSTGRES_PORT', '5432'),
            dbname=os.environ.get('POSTGRES_DB', 'gearcargo'), user=os.environ.get('POSTGRES_USER', 'gearcargo'),
            password=os.environ.get('POSTGRES_PASSWORD', ''))
    connection.set_session(readonly=True)
    return connection


def find_lookalikes(cur, user_id=None):
    """Groups of one account's expenses with the same vehicle, date, amount and type.

    Each group: user_id, vehicle_id, date, amount, type, ids, and how many of its expenses were
    imported under a source identity of their own (those are separate records at their source).
    """
    cur.execute("""
        SELECT entries.user_id, entries.vehicle_id, entries.date, entries.amount::numeric, entries.type,
               ARRAY_AGG(entries.id ORDER BY entries.id) AS ids,
               COUNT(DISTINCT identities.target_id) AS with_own_source
        FROM entries
        LEFT JOIN import_identities AS identities
               ON identities.target_id = entries.id AND identities.user_id = entries.user_id
              AND identities.entity_kind = ANY(%(kinds)s)
        WHERE %(user_id)s IS NULL OR entries.user_id = %(user_id)s
        GROUP BY entries.user_id, entries.vehicle_id, entries.date, entries.amount::numeric, entries.type
        HAVING COUNT(DISTINCT entries.id) > 1
        ORDER BY entries.user_id, entries.type, entries.date, entries.vehicle_id
    """, {'kinds': list(IDENTITY_KINDS), 'user_id': user_id})
    columns = ('user_id', 'vehicle_id', 'date', 'amount', 'type', 'ids', 'with_own_source')
    return [dict(zip(columns, row)) for row in cur.fetchall()]


def main():
    parser = argparse.ArgumentParser(description='List GearCargo expenses that look alike (read-only)')
    parser.add_argument('--execute', action='store_true', help='No longer supported: the script only reports')
    parser.add_argument('--user-id', type=int, default=None, help='Report one account only')
    args = parser.parse_args()
    if args.execute:
        print(WRITES_SUSPENDED, file=sys.stderr)
        return WRITES_SUSPENDED_EXIT_CODE

    connection = get_db_connection()
    try:
        with connection.cursor() as cur:
            groups = find_lookalikes(cur, args.user_id)
    finally:
        connection.close()

    if not groups:
        print('No expenses share vehicle, date, amount and type.')
        return 0
    print(f'{len(groups)} group(s) of expenses share vehicle, date, amount and type. Nothing was changed.\n')
    for group in groups:
        print(f"  user={group['user_id']} vehicle={group['vehicle_id']} [{group['type']}] date={group['date']} "
              f"amount={group['amount']:.2f} ids={group['ids']} imported as separate records: {group['with_own_source']}")
    return 0


if __name__ == '__main__':
    sys.exit(main())
