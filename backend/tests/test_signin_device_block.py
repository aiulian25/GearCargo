"""Failed sign-ins by a stranger do not lock other people out of the same browser (audit H-2).

A device block is keyed on the User-Agent, which every user of the same browser release sends. Three failed
sign-ins for made-up accounts, from three addresses, used to block that User-Agent for an hour, and the next
correct sign-in of anybody using that browser was refused.
"""
import importlib.util
from pathlib import Path

import pytest
from alembic.migration import MigrationContext
from alembic.operations import Operations

from app import db
from app.models import BlockedDevice, User
from app.routes import auth

MIGRATION_FILE = Path(__file__).parents[1] / 'migrations/versions/lift_automatic_device_blocks.py'
COMMON_BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:145.0) Gecko/20100101 Firefox/145.0'
OTHER_BROWSER = ('Mozilla/5.0 (Macintosh; Intel Mac OS X 15_1) AppleWebKit/605.1.15 (KHTML, like Gecko) '
                 'Version/18.1 Safari/605.1.15')
VICTIM_EMAIL = 'victim@example.invalid'
ADMINISTRATOR_EMAIL = 'administrator@example.invalid'
PASSWORD = 'StrongPass123!'
WRONG_PASSWORD = 'WrongPass123!'
VICTIM_ADDRESS = '8.8.8.8'
# One failure per address and per made-up account, so neither the address block nor the account lockout
# answers; twice as many failures as used to block the browser.
STRANGER_ADDRESSES = ('5.5.5.1', '5.5.5.2', '5.5.5.3', '5.5.5.4', '5.5.5.5', '5.5.5.6')
SIGNED_IN = 200
CREATED = 201
WRONG_CREDENTIALS = 401
REFUSED = 403
DEVICE_BLOCK = 'device'
AUTOMATIC = 'auto'
MANUAL = 'manual'


@pytest.fixture(autouse=True)
def database_lockout_counter(monkeypatch):
    """The database counter is per test; the Redis one CI shares is not."""
    monkeypatch.setattr(auth, 'redis_client', None)


def add_account(app, email, is_admin=False):
    with app.app_context():
        account = User(username=email.split('@')[0], email=email, is_active=True, is_admin=is_admin)
        account.set_password(PASSWORD)
        db.session.add(account)
        db.session.commit()
        return account.id


def sign_in(app, email, password, address, browser):
    return app.test_client().post('/api/auth/login', json={'email': email, 'password': password},
                                  headers={'User-Agent': browser}, environ_base={'REMOTE_ADDR': address})


def device_block(browser, block_type):
    """An active block without expiry, as releases before automatic blocks expired left them."""
    return BlockedDevice(device_fingerprint=BlockedDevice.generate_fingerprint(browser), user_agent=browser,
                         block_type=block_type, is_active=True)


def upgrade_database(app):
    specification = importlib.util.spec_from_file_location('lift_automatic_device_blocks', MIGRATION_FILE)
    migration = importlib.util.module_from_spec(specification)
    specification.loader.exec_module(migration)
    with app.app_context(), db.engine.begin() as connection:
        with Operations.context(MigrationContext.configure(connection)):
            migration.upgrade()


def test_failed_sign_ins_by_a_stranger_do_not_lock_others_out_of_the_same_browser(app):
    add_account(app, VICTIM_EMAIL)

    failures = [sign_in(app, f'nobody{index}@example.invalid', WRONG_PASSWORD, address, COMMON_BROWSER).status_code
                for index, address in enumerate(STRANGER_ADDRESSES)]
    victim = sign_in(app, VICTIM_EMAIL, PASSWORD, VICTIM_ADDRESS, COMMON_BROWSER)

    assert failures == [WRONG_CREDENTIALS] * len(STRANGER_ADDRESSES)
    assert victim.status_code == SIGNED_IN, victim.get_json()


def test_a_browser_an_administrator_blocked_is_still_refused(app, auth_headers):
    administrator = add_account(app, ADMINISTRATOR_EMAIL, is_admin=True)
    add_account(app, VICTIM_EMAIL)

    blocked = app.test_client().post('/api/admin/blocked/device', json={'user_agent': COMMON_BROWSER},
                                     headers=auth_headers(administrator, is_admin=True))
    refused = sign_in(app, VICTIM_EMAIL, PASSWORD, VICTIM_ADDRESS, COMMON_BROWSER)
    other_browser = sign_in(app, VICTIM_EMAIL, PASSWORD, VICTIM_ADDRESS, OTHER_BROWSER)

    assert blocked.status_code == CREATED, blocked.get_json()
    assert (refused.status_code, refused.get_json()['block_type']) == (REFUSED, DEVICE_BLOCK)
    assert other_browser.status_code == SIGNED_IN, other_browser.get_json()


def test_the_upgrade_lifts_automatic_device_blocks_and_keeps_an_administrators(app):
    add_account(app, VICTIM_EMAIL)
    with app.app_context():
        db.session.add_all([device_block(COMMON_BROWSER, AUTOMATIC), device_block(OTHER_BROWSER, MANUAL)])
        db.session.commit()
    before = sign_in(app, VICTIM_EMAIL, PASSWORD, VICTIM_ADDRESS, COMMON_BROWSER)

    upgrade_database(app)

    common_browser = sign_in(app, VICTIM_EMAIL, PASSWORD, VICTIM_ADDRESS, COMMON_BROWSER)
    other_browser = sign_in(app, VICTIM_EMAIL, PASSWORD, VICTIM_ADDRESS, OTHER_BROWSER)
    with app.app_context():
        active = [(block.user_agent, block.block_type) for block in BlockedDevice.query.filter_by(is_active=True)]
        lifted = BlockedDevice.query.filter_by(block_type=AUTOMATIC).one()
        lifted_state = (lifted.unblocked_at is not None, bool(lifted.unblock_reason))
    assert before.status_code == REFUSED
    assert common_browser.status_code == SIGNED_IN, common_browser.get_json()
    assert other_browser.status_code == REFUSED
    assert active == [(OTHER_BROWSER, MANUAL)]
    assert lifted_state == (True, True)
