"""B03 only. Serve a fresh B01 garage over a private Unix socket."""
from contextlib import closing
from io import BytesIO
import os
from pathlib import Path
import secrets
import shutil
import signal
import sqlite3
from tempfile import TemporaryDirectory

import pytest
from flask import abort, jsonify, request, Response
from PIL import Image, ImageDraw
from PIL.PngImagePlugin import PngInfo
from werkzeug.serving import make_server, WSGIRequestHandler

from app import create_app, db
from app.config import TestingConfig
from app.models import Attachment, FuelEntry, User
from app.services import fuel_price_service
from tests.performance_garages import seed_garage


def copy_database(source, destination):
    with closing(sqlite3.connect(source)) as src, closing(sqlite3.connect(destination)) as dst:
        src.backup(dst)


def receipt_png():
    """Size the synthetic image to exactly 1 MiB with a valid PNG text chunk."""
    image = Image.new('RGB', (680, 510), 'white')
    ImageDraw.Draw(image).multiline_text(
        (55, 65), 'GearCargo test receipt\n\nStation\n15 June 2026\n\nFuel 20 L\nTotal GBP 30.00',
        fill='black', font_size=34)

    def encode(padding):
        metadata = PngInfo()
        metadata.add_text('Comment', ' ' * padding)
        data = BytesIO()
        image.save(data, format='PNG', compress_level=0, pnginfo=metadata)
        return data.getvalue()

    return encode(1024 * 1024 - len(encode(0)))


def create_fixture(root, profile, patch):
    database = root / 'garage.sqlite'
    snapshot = root / 'snapshot.sqlite'

    class BrowserConfig(TestingConfig):
        SQLALCHEMY_DATABASE_URI = f'sqlite:///{database}'
        VOLUMES_PATH = str(root)
        UPLOAD_FOLDER = str(root / 'garage' / 'attachments')
        BACKUP_FOLDER = str(root / 'backups')
        RESTORE_STATE_FOLDER = None
        SESSION_TYPE = 'filesystem'
        SESSION_FILE_DIR = str(root / 'sessions')
        SESSION_COOKIE_SECURE = JWT_COOKIE_SECURE = False
        SECRET_KEY = secrets.token_hex(32)
        JWT_SECRET_KEY = secrets.token_hex(32)
        WTF_CSRF_SECRET_KEY = secrets.token_hex(32)
        ENCRYPTION_KEY = secrets.token_hex(32)
        REDIS_URL = RATELIMIT_STORAGE_URL = 'memory://'
        MAIL_ENABLED = SCHEDULER_ENABLED = UPDATE_CHECK_ENABLED = OCR_WORKER_ENABLED = False
        ADMIN_DOMAIN = USER_DOMAIN = GEOIP_DB_PATH = ''
        LOG_LEVEL = 'WARNING'

    # CLI mode skips the environment-driven default administrator.
    app = create_app(BrowserConfig, process_role='cli')
    # Per-car station lists can independently ask for live national prices.
    patch.setattr(fuel_price_service, 'get_prices', lambda *args, **kwargs: None)
    with app.app_context():
        db.create_all()
    garage = seed_garage(app, patch, root, profile)
    # Give both builds the same originals and both sizes before starting any timers.
    previews = app.test_cli_runner().invoke(args=['backfill-vehicle-thumbnails'])
    if previews.exit_code != 0:
        raise RuntimeError('Could not prepare benchmark thumbnails') from previews.exception
    vehicle_id = garage.vehicle_ids[0]
    with app.app_context():
        owner = db.session.get(User, garage.owner_id)
        owner.set_password('BrowserFixture123!')
        owner.email_verified = True
        owner.location_auto_detect = owner.login_alerts_enabled = False
        if os.environ.get('F02_LAYOUT_ONLY') == '1':
            # Exercise account switching without public registration or external checks.
            other = db.session.get(User, garage.other_owner_id)
            other.set_password('BrowserFixture123!')
            other.email_verified = True
            other.location_auto_detect = other.login_alerts_enabled = False
        db.session.commit()
        fuel_id = db.session.scalar(db.select(FuelEntry.id).filter_by(vehicle_id=vehicle_id)
                                    .order_by(FuelEntry.date.desc(), FuelEntry.id.desc()).limit(1))
    attachments = Path(app.config['UPLOAD_FOLDER'])
    shutil.copytree(attachments, root / 'receipts')
    copy_database(database, snapshot)

    @app.before_request
    def isolate_browser():
        # Only the loopback proxy supplies synthetic price responses.
        if request.path.startswith('/api/external/'):
            abort(503)
        if (request.path.startswith('/__b03/')
                and request.headers.get('X-B03-Fixture') != 'disposable-browser-only'):
            abort(403)

    @app.get('/__b03/state')
    def state():
        fill = db.session.get(FuelEntry, fuel_id)
        receipts = Attachment.query.filter_by(
            user_id=garage.owner_id, vehicle_id=vehicle_id, entry_id=fuel_id,
            category='receipt').order_by(Attachment.id.desc()).all()
        # Check the stored file itself as well as its committed row and link.
        return jsonify(profile=profile, vehicleId=vehicle_id, fuelId=fuel_id,
                       notes=fill.notes, receiptCount=len(receipts),
                       latestReceiptBytes=Path(receipts[0].filepath).stat().st_size if receipts else 0)

    @app.get('/__b03/receipt')
    def receipt():
        return Response(receipt_png(), mimetype='image/png')

    @app.post('/__b03/reset')
    def reset():
        # Called only between samples after the previous browser has closed.
        db.session.remove()
        db.engine.dispose()
        copy_database(snapshot, database)
        shutil.rmtree(attachments)
        shutil.copytree(root / 'receipts', attachments)
        return state()

    return app


class QuietHandler(WSGIRequestHandler):
    def log_request(self, *args, **kwargs):
        # Keep signed media query strings out of the benchmark logs.
        pass


def main():
    if os.environ.get('GC_BROWSER_QUEUE_TEST') != '1':
        raise RuntimeError('The disposable B03 fixture requires explicit opt-in.')
    profile = os.environ.get('GC_GARAGE_PROFILE', 'small')
    if profile not in ('small', 'large'):
        raise ValueError('Choose the small or large B01 garage')
    socket = Path(os.environ['GC_BACKEND_SOCKET'])
    if not socket.is_absolute() or socket.exists() or socket.is_symlink():
        raise ValueError('Use a fresh absolute socket path in a private directory')

    def stop(*_):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, stop)
    os.umask(0o077)
    with TemporaryDirectory(prefix='b03-', dir=socket.parent) as tmp, pytest.MonkeyPatch.context() as patch:
        app = create_fixture(Path(tmp), profile, patch)
        with make_server(f'unix://{socket}', 0, app, threaded=True, request_handler=QuietHandler) as server:
            try:
                # Between garages the runner requests a graceful stop with a
                # file next to the private socket. Keep SIGTERM for failures.
                server.timeout = 0.25
                stop_file = socket.with_suffix('.stop')
                while not stop_file.exists():
                    server.handle_request()
                stop_file.unlink()
            finally:
                socket.unlink(missing_ok=True)
                with app.app_context():
                    db.engine.dispose()


if __name__ == '__main__':
    main()
