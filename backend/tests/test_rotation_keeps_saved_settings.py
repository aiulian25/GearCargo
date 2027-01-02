"""FIX-123: key rotation never puts an old value back over one its owner saved during the run.

The app stays online while values are re-encrypted. The rotation read every value, re-encoded it
and wrote it back without looking again, so a backup passphrase replaced or cleared in between,
and acknowledged with HTTP 200, came back.
"""
import importlib.util
import sys
from pathlib import Path

import pytest
from sqlalchemy import update

from app import db
from app.models import BackupSchedule, User
from app.services import maintenance_cli
from app.utils import encryption
from app.utils.encryption import decrypt_field, encrypt_field

SCRIPT = Path(__file__).resolve().parents[2] / 'scripts' / 'reencrypt_pii.py'
OLD_PASSPHRASE, NEW_PASSPHRASE = 'the passphrase before the run', 'the passphrase saved during the run'
NEW_KEY = 'new-runtime-key-for-fix-123-rotation-1234'


@pytest.fixture()
def rotation(app, monkeypatch):
    """The rotation script, loaded against the test app with a new primary key and the old one still readable."""
    old_seed = app.config.get('ENCRYPTION_KEY') or app.config['SECRET_KEY']
    specification = importlib.util.spec_from_file_location('rotation_fix_123', SCRIPT)
    module = importlib.util.module_from_spec(specification)
    previous_path = sys.path[:]
    specification.loader.exec_module(module)
    sys.path[:] = previous_path
    monkeypatch.setattr(maintenance_cli, 'create_maintenance_app', lambda: app)

    def run(*arguments):
        monkeypatch.setitem(app.config, 'ENCRYPTION_KEY', NEW_KEY)
        monkeypatch.setitem(app.config, 'ENCRYPTION_KEYS_OLD', old_seed)
        monkeypatch.setattr(sys, 'argv', ['reencrypt_pii.py', *arguments])
        return module.main()

    return run


@pytest.fixture()
def schedule(app, user):
    saved = BackupSchedule(user_id=user.id, enabled=True, encryption_enabled=True,
                           backup_passphrase_encrypted=encrypt_field(OLD_PASSPHRASE))
    user.notification_email = encrypt_field('owner@example.invalid')
    db.session.add(saved)
    db.session.commit()
    return saved


def owner_saves_during_the_run(monkeypatch, schedule_id, new_value):
    """Another connection commits the owner's change just before the rotation writes that schedule."""
    real_decrypt = encryption.decrypt_field
    saved = []

    def decrypt_then_let_the_owner_save(ciphertext):
        plaintext = real_decrypt(ciphertext)
        if plaintext == OLD_PASSPHRASE and not saved:
            saved.append(True)
            with db.engine.begin() as connection:
                connection.execute(update(BackupSchedule).where(BackupSchedule.id == schedule_id).values(
                    backup_passphrase_encrypted=new_value, encryption_enabled=new_value is not None))
        return plaintext

    monkeypatch.setattr(encryption, 'decrypt_field', decrypt_then_let_the_owner_save)


def stored(schedule_id):
    db.session.expire_all()
    return db.session.get(BackupSchedule, schedule_id)


def test_a_passphrase_replaced_during_the_run_stays_replaced(app, rotation, schedule, monkeypatch, capsys):
    monkeypatch.setitem(app.config, 'ENCRYPTION_KEY', NEW_KEY)
    replacement = encrypt_field(NEW_PASSPHRASE)
    owner_saves_during_the_run(monkeypatch, schedule.id, replacement)

    rotation('--execute')

    assert stored(schedule.id).backup_passphrase_encrypted == replacement
    assert decrypt_field(stored(schedule.id).backup_passphrase_encrypted) == NEW_PASSPHRASE
    report = capsys.readouterr().out
    assert 'Changed during the run : 1' in report
    assert OLD_PASSPHRASE not in report and NEW_PASSPHRASE not in report


def test_a_passphrase_cleared_during_the_run_stays_cleared(app, rotation, schedule, monkeypatch):
    owner_saves_during_the_run(monkeypatch, schedule.id, None)

    rotation('--execute')

    after = stored(schedule.id)
    assert (after.backup_passphrase_encrypted, after.encryption_enabled) == (None, False)


def test_untouched_values_are_rewritten_under_the_new_key(app, user, rotation, schedule, capsys):
    before_schedule, before_email = schedule.backup_passphrase_encrypted, user.notification_email

    rotation('--execute')

    after, owner = stored(schedule.id), db.session.get(User, user.id)
    assert after.backup_passphrase_encrypted != before_schedule and owner.notification_email != before_email
    app.config['ENCRYPTION_KEYS_OLD'] = ''
    assert decrypt_field(after.backup_passphrase_encrypted) == OLD_PASSPHRASE
    assert decrypt_field(owner.notification_email) == 'owner@example.invalid'
    assert 'Changed during the run : 0' in capsys.readouterr().out


def test_a_dry_run_writes_nothing(app, user, rotation, schedule):
    before_schedule, before_email = schedule.backup_passphrase_encrypted, user.notification_email

    rotation()

    assert stored(schedule.id).backup_passphrase_encrypted == before_schedule
    assert db.session.get(User, user.id).notification_email == before_email


# FIX-124: queued deliveries are rotated too, and "complete" means readable with the new key alone.
from datetime import datetime
import json

from app.models import ScheduledEffect

DELIVERY = {'to': 'owner@example.invalid', 'subject': 'Backup ready'}


def queued(user, kind, payload):
    effect = ScheduledEffect(user_id=user.id, job_name='fixture', occurrence_at=datetime(2026, 12, 1), effect_key=kind,
                             kind=kind, payload=payload, status='recorded' if payload is None else 'pending',
                             attempts=0, next_attempt_at=datetime(2026, 12, 1), created_at=datetime(2026, 12, 1))
    db.session.add(effect)
    db.session.commit()
    return effect.id


def readable_with_the_new_key_alone(app, monkeypatch, stored):
    monkeypatch.setitem(app.config, 'ENCRYPTION_KEYS_OLD', '')
    return decrypt_field(stored)


def test_queued_deliveries_are_rotated_and_receipts_are_left_empty(app, user, rotation, schedule, monkeypatch, capsys):
    ids = [queued(user, kind, encrypt_field(json.dumps(DELIVERY))) for kind in ('email', 'push', 'backup')]
    receipt = queued(user, 'generation', None)

    exit_code = rotation('--execute')

    printed = capsys.readouterr().out
    assert exit_code == 0 and 'Deliveries updated     : 3' in printed and 'queued deliveries included' in printed
    db.session.remove()
    for effect_id in ids:
        payload = db.session.get(ScheduledEffect, effect_id).payload
        assert json.loads(readable_with_the_new_key_alone(app, monkeypatch, payload)) == DELIVERY
    assert db.session.get(ScheduledEffect, receipt).payload is None


def test_a_preview_reports_what_still_needs_the_old_key_and_changes_nothing(app, user, rotation, schedule, capsys):
    effect_id = queued(user, 'email', encrypt_field(json.dumps(DELIVERY)))
    before = db.session.get(ScheduledEffect, effect_id).payload

    exit_code = rotation()

    assert exit_code == 0 and 'Unreadable without an old key: 3' in capsys.readouterr().out
    db.session.remove()
    assert db.session.get(ScheduledEffect, effect_id).payload == before


def test_a_value_no_key_can_read_makes_the_run_incomplete(app, user, rotation, schedule, monkeypatch, capsys):
    monkeypatch.setitem(app.config, 'ENCRYPTION_KEY', 'a-key-nobody-kept-0123456789abcdef0123456789')
    lost = queued(user, 'email', encrypt_field(json.dumps(DELIVERY)))

    exit_code = rotation('--execute')

    printed = capsys.readouterr().out
    assert exit_code == 2 and 'NOT COMPLETE' in printed and 'can now remove' not in printed
    assert f'scheduled_effects id={lost} field=payload' in printed


def test_a_value_changed_during_the_run_makes_it_incomplete_until_the_next_run(app, rotation, schedule, monkeypatch, capsys):
    monkeypatch.setitem(app.config, 'ENCRYPTION_KEY', NEW_KEY)  # the app already writes with the new key
    owner_saves_during_the_run(monkeypatch, schedule.id, encrypt_field(NEW_PASSPHRASE))

    assert rotation('--execute') == 2
    assert 'Run once more' in capsys.readouterr().out
