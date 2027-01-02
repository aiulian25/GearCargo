"""Every expense is a base row plus a detail row of its type. This finds base rows left without one.

The application cannot create such an expense; an incomplete database restore can. The ledger still
counts its amount, while everything that reads expenses by type (the record scan, a personal backup)
joins the two tables and so never sees it (FIX-121).
"""
from sqlalchemy import select

from app.models import Entry


def _detail_tables():
    """(type, detail table) for each kind of expense that keeps its details in a table of its own."""
    base = Entry.__table__
    return [(identity, mapper.local_table) for identity, mapper in sorted(Entry.__mapper__.polymorphic_map.items())
            if mapper.local_table is not base]


def expenses_without_details(connection, user_id=None):
    """(entry id, type) of each expense whose detail row is missing, for one account or for all."""
    base = Entry.__table__
    found = []
    for identity, detail in _detail_tables():
        statement = select(base.c.id, base.c.type).where(
            base.c.type == identity, ~select(detail.c.id).where(detail.c.id == base.c.id).exists())
        if user_id is not None:
            statement = statement.where(base.c.user_id == user_id)
        found.extend(tuple(row) for row in connection.execute(statement.order_by(base.c.id)))
    return found
