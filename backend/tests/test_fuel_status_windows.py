"""P04-B. The requested fills can be a sparse subset of several histories."""

from app import db
from app.models import User
from app.services.fuel_efficiency import measurement_statuses
from tests.fuel_status_reference import full_statuses
from tests.test_fuel_measurement_status import add_fills, km_vehicle


def test_sparse_windows_include_unrequested_readings_and_resets(user):
    a, b, c = (km_vehicle(user, name) for name in ('A', 'B', 'C'))
    tied = add_fills(user, a, [
        (100, 5, True), (800, 5, True), (600, 5, True), (-1, 2, False),
        (900, 5, True), (1100, 5, True), (1000, 5, True), (1200, 5, True),
    ])
    # The preceding 800 and intervening 1100 both change a requested
    # reading to a regression. Only ID distinguishes the same-day fills.
    for row in tied[2:]:
        row.date = tied[1].date
    no_anchor = add_fills(user, b, [(0, 2, False), (None, 5, True), (200, 5, True)])
    broken = add_fills(user, c, [(300, 5, True), (None, None, False), (400, 5, True)])

    requested = [tied[6], no_anchor[-1], tied[2], broken[-1], tied[4]]
    expected = full_statuses(user.id, a.id, b.id, c.id)
    assert [expected[row.id] for row in requested] == [
        'odometer_regression', 'first_full_fill', 'odometer_regression',
        'first_full_fill', 'first_full_fill',
    ]
    assert measurement_statuses(user.id, iter(requested)) == {row.id: expected[row.id] for row in requested}


def test_status_windows_scope_both_anchor_and_history_to_owner(user):
    other = User(username='other', email='other@example.invalid', password_hash='unused')
    db.session.add(other)
    mine, theirs = km_vehicle(user), km_vehicle(other)
    anchor, misplaced, target = add_fills(user, mine, [(100, 5, True), (900, 5, True), (200, 5, True)])
    misplaced.user_id = other.id
    wrong_vehicle, = add_fills(user, theirs, [(500, 5, True)])

    # A mismatched entry must neither seed a window nor appear within it.
    assert measurement_statuses(user.id, [target]) == {target.id: 'measured'}
    assert measurement_statuses(user.id, [wrong_vehicle, target, misplaced, anchor]) == {
        anchor.id: 'first_full_fill', target.id: 'measured',
    }
