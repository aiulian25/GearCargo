"""Regression tests for M2: timeline pagination must not duplicate entries or
drop insurance policies.

The old `get_vehicle_timeline` spliced insurance into every entry page with
buffer/offset arithmetic (`db_offset = (page-1)*per_page - insurance_total`,
`db_limit = per_page + len(insurance)`). Two bugs fell out of it:

  * page 2+ re-served entries already shown on page 1 (the offset was clamped
    back by insurance_total), and
  * policies that sorted past page 1's cut were never emitted again.

The fix paginates ENTRIES ONLY (plain offset/limit) and ships the full, small
insurance set once under a top-level ``insurance`` key on page 1 of the ``all``
view, which the client merges in. These tests pin that contract.

NB: the endpoint clamps per_page to a minimum of 10, so a real multi-page
dataset needs > 10 entries — we seed 25 and page by 10.
"""

from datetime import date

import pytest

from app import db
from app.models import ParkingEntry, User
from app.models.fuel import FuelEntry
from app.models.vehicle import Vehicle
from app.models.insurance import InsurancePolicy

PER_PAGE = 10          # the endpoint's minimum; smaller values are clamped up
N_ENTRIES = 25         # → 3 entry pages (10/10/5)
N_POLICIES = 3


def _seed(n_entries=N_ENTRIES, n_policies=N_POLICIES):
    """Create a user + vehicle, `n_entries` fuel entries with distinct
    descending dates, and `n_policies` insurance policies whose start dates sit
    OLDER than every entry (the arrangement that made the old code both drop
    them and re-serve entries). Returns (user_id, vehicle_id, entry_ids,
    policy_ids)."""
    u = User(username="tluser", email="tl@example.com", is_active=True)
    u.set_password("StrongPass123!")
    db.session.add(u)
    db.session.commit()

    v = Vehicle(user_id=u.id, name="Timeline Car")
    db.session.add(v)
    db.session.commit()

    entry_ids = []
    for i in range(n_entries):
        # e[0] newest … e[n-1] oldest. FuelEntry is the polymorphic subclass for
        # type='fuel'; a bare Entry(type='fuel') would mis-map subclass columns.
        e = FuelEntry(
            title=f"Fill {i}",
            description=f"Fill {i}",
            amount=50 + i,
            date=date(2026, 1, n_entries - i),  # 25,24,…,1 → strictly descending
            user_id=u.id,
            vehicle_id=v.id,
        )
        db.session.add(e)
        db.session.commit()
        entry_ids.append(e.id)

    policy_ids = []
    for i in range(n_policies):
        p = InsurancePolicy(
            vehicle_id=v.id,
            user_id=u.id,
            provider=f"Provider {i}",
            premium=100 + i,
            # Not the account's currency: the feed must report the policy's own.
            currency="USD",
            payment_frequency="annual",
            start_date=date(2025, 6, i + 1),   # older than all 2026 entries
            end_date=date(2026, 6, i + 1),
        )
        db.session.add(p)
        db.session.commit()
        policy_ids.append(p.id)

    return u.id, v.id, entry_ids, policy_ids


def _get(client, headers, vid, page, per_page=PER_PAGE, type_="all"):
    resp = client.get(
        f"/api/vehicles/{vid}/timeline?page={page}&per_page={per_page}&type={type_}",
        headers=headers,
    )
    assert resp.status_code == 200, (resp.status_code, resp.data[:200])
    return resp.get_json()


def test_no_duplicate_entries_across_pages(app, client, auth_headers):
    """Walking every page of the combined feed yields each entry exactly once
    (the old code re-served page-1 entries on later pages)."""
    with app.app_context():
        uid, vid, entry_ids, _ = _seed()
    headers = auth_headers(uid)

    seen, page = [], 1
    while True:
        data = _get(client, headers, vid, page)
        seen += [r["id"] for r in data["entries"] if r["type"] != "insurance"]
        if not data["has_next"]:
            break
        page += 1
        assert page < 20  # runaway guard

    assert len(seen) == len(set(seen)) == N_ENTRIES   # no dupes, none dropped
    assert set(seen) == set(entry_ids)


def test_all_policies_delivered_once_on_page_one(app, client, auth_headers):
    """Every policy ships on page 1 under `insurance`, and only there (the old
    code emitted policies inline and dropped those past page 1's cut)."""
    with app.app_context():
        uid, vid, entry_ids, policy_ids = _seed(n_policies=PER_PAGE + 2)
    headers = auth_headers(uid)

    p1 = _get(client, headers, vid, 1)
    assert "insurance" in p1
    assert [r["id"] for r in p1["insurance"]] == policy_ids[::-1]
    assert all(r["type"] == "insurance" for r in p1["insurance"])
    assert all(r["currency"] == "USD" for r in p1["insurance"])
    # page-1 `entries` are pure entries — no insurance spliced in
    assert [r["id"] for r in p1["entries"]] == entry_ids[:PER_PAGE]
    assert all(r["type"] == "fuel" for r in p1["entries"])

    for page in (2, 3):
        data = _get(client, headers, vid, page)
        assert "insurance" not in data
        assert data["total"] == len(entry_ids) + len(policy_ids)
        assert [r["id"] for r in data["entries"]] == entry_ids[(page - 1) * PER_PAGE:page * PER_PAGE]
        assert all(r["type"] == "fuel" for r in data["entries"])


def test_total_counts_entries_plus_insurance(app, client, auth_headers):
    """`total` still reflects entries + policies (the displayed count)."""
    with app.app_context():
        uid, vid, _, _ = _seed()
    data = _get(client, auth_headers(uid), vid, 1)
    assert data["total"] == N_ENTRIES + N_POLICIES  # 25 + 3


def test_archived_vehicle_with_policies_but_no_entries(app, client, auth_headers):
    with app.app_context():
        uid, vid, _, policy_ids = _seed(n_entries=0, n_policies=PER_PAGE + 1)
        db.session.get(Vehicle, vid).archived = True
        other = User(username="another", email="another@example.invalid", is_active=True,
                     password_hash="unused")
        db.session.add(other)
        db.session.commit()
        other_id = other.id

    data = _get(client, auth_headers(uid), vid, 1)
    assert data["entries"] == []
    assert [p["id"] for p in data["insurance"]] == policy_ids[::-1]
    assert data["total"] == len(policy_ids)
    assert data["pages"] == 1 and not data["has_next"]
    for kind in ("all", "insurance"):
        response = client.get(f"/api/vehicles/{vid}/timeline?type={kind}", headers=auth_headers(other_id))
        assert response.status_code == 404


def test_policy_read_failure_does_not_report_an_empty_timeline(app, client, auth_headers, monkeypatch):
    with app.app_context():
        uid, vid, _, _ = _seed(n_entries=0, n_policies=1)

    def unavailable(policy):
        raise RuntimeError("Policy unavailable")

    monkeypatch.setattr(InsurancePolicy, "annualized_premium", property(unavailable))
    monkeypatch.setitem(app.config, "PROPAGATE_EXCEPTIONS", False)
    response = client.get(f"/api/vehicles/{vid}/timeline", headers=auth_headers(uid))
    assert response.status_code == 500
    assert "entries" not in response.get_json()


def test_has_next_tracks_entries_only(app, client, auth_headers):
    """Policies must not create a third page after exactly two pages of entries."""
    with app.app_context():
        uid, vid, _, _ = _seed(n_entries=2 * PER_PAGE)
    headers = auth_headers(uid)
    first = _get(client, headers, vid, 1)
    last = _get(client, headers, vid, 2)
    assert first["pages"] == last["pages"] == 2
    assert first["has_next"] is True
    assert last["has_next"] is False


def test_filtered_view_has_no_insurance_key(app, client, auth_headers):
    """A type filter (e.g. fuel) paginates only that type and carries no
    insurance payload."""
    with app.app_context():
        uid, vid, entry_ids, _ = _seed(n_entries=PER_PAGE + 1)
        db.session.add(ParkingEntry(user_id=uid, vehicle_id=vid, date=date(2026, 2, 1),
                                    title="Garage", amount=15, parking_type="garage"))
        db.session.commit()
    headers = auth_headers(uid)
    for page, expected in enumerate((entry_ids[:PER_PAGE], entry_ids[PER_PAGE:]), start=1):
        data = _get(client, headers, vid, page, type_="fuel")
        assert "insurance" not in data
        assert data["total"] == len(entry_ids)
        assert [r["id"] for r in data["entries"]] == expected
        assert all(r["type"] == "fuel" for r in data["entries"])


@pytest.mark.parametrize("tied_dates", [False, True])
def test_insurance_only_view_paginates_policies(app, client, auth_headers, tied_dates):
    """The insurance filter pages policies in `entries`, newest first."""
    with app.app_context():
        uid, vid, _, policy_ids = _seed(n_entries=1, n_policies=PER_PAGE + 2)
        newest = policy_ids[::-1]
        if tied_dates:
            # Tie policies 1 and 3 across the cutoff. Both precede policy 2.
            db.session.get(InsurancePolicy, policy_ids[0]).start_date = date(2025, 6, 3)
            db.session.commit()
            newest[-2:] = policy_ids[:2]
    headers = auth_headers(uid)
    for page, expected in enumerate((newest[:PER_PAGE], newest[PER_PAGE:], []), start=1):
        data = _get(client, headers, vid, page, type_="insurance")
        assert "insurance" not in data
        assert data["total"] == len(policy_ids)
        assert data["pages"] == 2
        assert data["has_next"] == (page == 1)
        assert data["has_prev"] == (page > 1)
        assert [r["id"] for r in data["entries"]] == expected
        assert all(r["type"] == "insurance" for r in data["entries"])
