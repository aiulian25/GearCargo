"""FIX-030: a new account without a chosen theme takes the deployment's DEFAULT_THEME."""
import pytest

from app import db, init_default_admin
from app.models import User
from app.routes import auth

PASSWORD = 'Unbreached-Passphrase-4821'
CONFIGURED_ADMINISTRATOR = 'configured@example.invalid'
CASES = [('dark', 'dark'), ('light', 'light'), (' Light ', 'light'), ('purple', 'dark'), ('', 'dark'), (None, 'dark')]


@pytest.fixture(autouse=True)
def offline(app, monkeypatch):
    monkeypatch.setattr(auth, 'check_password_breach', lambda password: 0)
    with app.app_context():
        yield


def configure(app, value):
    if value is None:
        app.config.pop('DEFAULT_THEME', None)
    else:
        app.config['DEFAULT_THEME'] = value


def register(client, name='owner'):
    response = client.post('/api/auth/register', json={
        'email': f'{name}@example.invalid', 'username': name, 'password': PASSWORD})
    assert response.status_code == 201, response.get_json()
    return User.query.filter_by(username=name).one()


@pytest.mark.parametrize('configured, expected', CASES)
def test_a_registered_account_takes_the_configured_theme(app, client, configured, expected):
    configure(app, configured)
    assert register(client).theme == expected


@pytest.mark.parametrize('configured, expected', CASES)
def test_the_first_administrator_from_the_environment_takes_it_too(app, monkeypatch, configured, expected):
    configure(app, configured)
    monkeypatch.setenv('ADMIN_EMAIL', CONFIGURED_ADMINISTRATOR)
    monkeypatch.setenv('ADMIN_PASSWORD', PASSWORD)
    init_default_admin(app)
    assert User.query.filter_by(email=CONFIGURED_ADMINISTRATOR).one().theme == expected


def test_an_explicit_choice_and_existing_accounts_are_left_alone(app, client, user, auth_headers):
    configure(app, 'light')
    chosen = User(username='chosen', email='chosen@example.invalid', theme='dark')
    chosen.set_password(PASSWORD)
    db.session.add(chosen)
    db.session.commit()
    assert chosen.theme == 'dark'
    # `user` was created before the setting changed: it keeps what it had.
    before = user.theme
    configure(app, 'dark' if before == 'light' else 'light')
    profile = client.get('/api/auth/me', headers=auth_headers(user.id)).get_json()
    assert (profile.get('user') or profile)['theme'] == before


def test_the_account_theme_is_what_a_later_sign_in_returns(app, client):
    configure(app, 'light')
    account = register(client, 'later')
    configure(app, 'dark')
    response = client.post('/api/auth/login', json={'email': account.email, 'password': PASSWORD})
    assert response.status_code == 200, response.get_json()
    assert response.get_json()['user']['theme'] == 'light'
