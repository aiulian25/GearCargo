"""FIX-125: maintenance scripts start nothing of the application's own and keep out of a restore's way."""
import importlib.util
import sys
from pathlib import Path

import pytest

import app as app_module
from app import db
from app.models import Attachment, User
from app.services import maintenance_cli
from app.services import restore_transaction as tx
from app.utils.encryption import encrypt_field

SCRIPTS = Path(__file__).resolve().parents[2] / 'scripts'
STORED_SIZE, REAL_SIZE = 9, 14


def script(name):
    specification = importlib.util.spec_from_file_location(f'maintenance_{name}', SCRIPTS / f'{name}.py')
    module = importlib.util.module_from_spec(specification)
    previous_path = sys.path[:]
    specification.loader.exec_module(module)
    sys.path[:] = previous_path
    return module


@pytest.fixture
def run(app, monkeypatch, capsys):
    """Run a script's main() on the test database and return its exit code and what it printed."""
    monkeypatch.setattr(maintenance_cli, 'create_maintenance_app', lambda: app)

    def run_script(name, *arguments):
        monkeypatch.setattr(sys, 'argv', [f'{name}.py', *arguments])
        exit_code = script(name).main()
        db.session.remove()
        return exit_code, capsys.readouterr()

    return run_script


@pytest.fixture
def stored(app, user, tmp_path):
    """An attachment recorded smaller than its file, and a setting encrypted with a key being retired."""
    real_file = tmp_path / 'receipt.pdf'
    real_file.write_bytes(b'x' * REAL_SIZE)
    attachment = Attachment(user_id=user.id, filename='receipt.pdf', original_filename='receipt.pdf',
                            filepath=str(real_file), file_type='application/pdf', file_size=STORED_SIZE)
    user.notification_email = encrypt_field('owner@example.invalid')
    db.session.add(attachment)
    db.session.commit()
    retired_key = app.config.get('ENCRYPTION_KEY') or app.config['SECRET_KEY']
    app.config.update(ENCRYPTION_KEY='a-new-primary-key-for-fix-125-0123456789', ENCRYPTION_KEYS_OLD=retired_key)
    return attachment.id, user.id


def as_stored(ids):
    attachment_id, user_id = ids
    db.session.remove()
    return db.session.get(Attachment, attachment_id).file_size, db.session.get(User, user_id).notification_email


def test_the_maintenance_app_runs_no_recovery_and_creates_no_administrator(app, monkeypatch):
    from app.config import Config
    monkeypatch.setattr(Config, 'SQLALCHEMY_DATABASE_URI', app.config['SQLALCHEMY_DATABASE_URI'])
    monkeypatch.setattr(app_module, 'init_default_admin', lambda *_: pytest.fail('created an administrator'))
    monkeypatch.setattr(tx, 'recover_unfinished', lambda *_: pytest.fail('ran restore recovery'))
    monkeypatch.setenv('ADMIN_EMAIL', 'first-admin@example.invalid')
    monkeypatch.setenv('ADMIN_PASSWORD', 'Unbreached-Passphrase-4821')

    maintenance_app = maintenance_cli.create_maintenance_app()

    with maintenance_app.app_context():
        assert User.query.count() == 0
        db.session.remove()
        db.engine.dispose()


@pytest.mark.parametrize('name', ['repair_attachment_file_sizes', 'reencrypt_pii'])
def test_a_preview_changes_nothing(run, stored, name):
    before = as_stored(stored)

    exit_code, _ = run(name)

    assert exit_code == 0 and as_stored(stored) == before


@pytest.mark.parametrize('name', ['repair_attachment_file_sizes', 'reencrypt_pii'])
@pytest.mark.parametrize('arguments', [(), ('--execute',)])
def test_nothing_runs_while_a_restore_awaits_recovery(app, run, stored, name, arguments):
    before = as_stored(stored)
    journal_path = tx.state_root() / 'active.json'
    tx.atomic_json(journal_path, {'version': 999, 'id': 'a' * 32, 'phase': 'unknown'})
    journal = journal_path.read_bytes()

    exit_code, printed = run(name, *arguments)

    assert exit_code == maintenance_cli.BLOCKED_EXIT_CODE
    assert 'requires recovery' in printed.err and 'Nothing was read or changed' in printed.err
    assert as_stored(stored) == before and journal_path.read_bytes() == journal


def test_nothing_runs_while_a_restore_holds_the_installation(app, run, stored):
    import threading
    before = as_stored(stored)
    held, release = threading.Event(), threading.Event()

    def restore():
        with app.app_context(), tx.activity_guard(exclusive=True):
            held.set()
            release.wait(timeout=20)

    holder = threading.Thread(target=restore)
    holder.start()
    assert held.wait(timeout=10)
    try:
        exit_code, printed = run('repair_attachment_file_sizes', '--execute')
    finally:
        release.set()
        holder.join(timeout=10)

    assert exit_code == maintenance_cli.BLOCKED_EXIT_CODE and 'Not started' in printed.err
    assert as_stored(stored) == before


def test_execution_still_repairs_and_rotates_and_a_second_run_finds_nothing(run, stored):
    stored_size, stored_setting = as_stored(stored)

    assert run('repair_attachment_file_sizes', '--execute')[0] == 0
    assert run('reencrypt_pii', '--execute')[0] == 0

    repaired_size, rotated_setting = as_stored(stored)
    assert (stored_size, repaired_size) == (STORED_SIZE, REAL_SIZE) and rotated_setting != stored_setting
    _, again = run('repair_attachment_file_sizes', '--execute')
    assert 'Repaired        : 0' in again.out
    assert as_stored(stored) == (repaired_size, rotated_setting)
