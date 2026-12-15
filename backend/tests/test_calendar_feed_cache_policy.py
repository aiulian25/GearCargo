"""Audit N-09: no cache may keep an answer to a calendar feed link.

The link is the credential, and the feed answered with no cache policy at all. A cache in front of the app that
keeps answers by default then went on serving the reminders after the link was revoked at the origin. Every
answer to a feed link now says `Cache-Control: private, no-store`.
"""
from datetime import datetime, timedelta, timezone

import jwt
import pytest

from app import create_app, db
from app.models import Reminder
from app.utils.timeutils import utc_today

FEED_TOKEN_URL = '/api/calendar/feed-token'
FEED_URL = '/api/calendar/feed/{token}'
SYNC_STATUS_URL = '/api/calendar/sync-status'
BROKEN_LINK = FEED_URL.format(token='not-a-link')
PRIVATE_AND_NEVER_STORED = 'private, no-store'
REMINDER_TITLE = b'Brake fluid change'
FEED_PURPOSE = 'calendar_feed'
ANOTHER_PURPOSE = 'access'
UNKNOWN_ACCOUNT = 999_999
REQUESTS_ALLOWED = 2
RATE_LIMIT = f'{REQUESTS_ALLOWED} per minute'


def cache_policy(answer):
    return answer.headers.get('Cache-Control')


def signed_link(app, **claims):
    in_one_day = datetime.now(timezone.utc) + timedelta(days=1)
    token = jwt.encode({'type': FEED_PURPOSE, 'exp': in_one_day, **claims}, app.config['JWT_SECRET_KEY'],
                       algorithm='HS256')
    return FEED_URL.format(token=token)


def link_that_is_not_signed(app, user):
    return BROKEN_LINK


def link_with_another_purpose(app, user):
    return signed_link(app, user_id=user.id, type=ANOTHER_PURPOSE)


def link_past_its_expiry(app, user):
    return signed_link(app, user_id=user.id, exp=datetime.now(timezone.utc) - timedelta(minutes=1))


def link_without_the_feed_secret(app, user):
    return signed_link(app, user_id=user.id)


def link_of_an_unknown_account(app, user):
    return signed_link(app, user_id=UNKNOWN_ACCOUNT)


@pytest.fixture()
def feed_link(client, user, auth_headers):
    db.session.add(Reminder(user_id=user.id, title=REMINDER_TITLE.decode(), due_date=utc_today() + timedelta(days=3),
                            calendar_sync=True))
    db.session.commit()
    issued = client.post(FEED_TOKEN_URL, headers=auth_headers(user.id))
    return FEED_URL.format(token=issued.get_json()['token'])


@pytest.fixture()
def rate_limited_client(app):
    # With the limiter enabled, as production runs it.
    config = type('RateLimitedConfig', (), {**app.config, 'RATELIMIT_ENABLED': True,
                                            'RATELIMIT_STORAGE_URL': 'memory://', 'RATELIMIT_DEFAULT': RATE_LIMIT})
    rate_limited_app = create_app(config)
    yield rate_limited_app.test_client()
    with rate_limited_app.app_context():
        db.session.remove()
        db.engine.dispose()


def test_a_live_feed_is_not_to_be_stored(client, feed_link):
    answer = client.get(feed_link)

    assert answer.status_code == 200
    assert REMINDER_TITLE in answer.data
    assert cache_policy(answer) == PRIVATE_AND_NEVER_STORED


def test_the_answer_to_a_revoked_link_is_not_to_be_stored(client, user, auth_headers, feed_link):
    assert cache_policy(client.get(feed_link)) == PRIVATE_AND_NEVER_STORED
    client.delete(FEED_TOKEN_URL, headers=auth_headers(user.id))

    refused = client.get(feed_link)

    assert refused.status_code == 401
    assert REMINDER_TITLE not in refused.data
    assert cache_policy(refused) == PRIVATE_AND_NEVER_STORED


@pytest.mark.parametrize('build_link, status', [
    (link_that_is_not_signed, 401),
    (link_with_another_purpose, 401),
    (link_past_its_expiry, 401),
    (link_without_the_feed_secret, 401),
    (link_of_an_unknown_account, 404),
], ids=['not signed', 'another purpose', 'past its expiry', 'without the feed secret', 'unknown account'])
def test_a_refusal_is_not_to_be_stored(app, client, user, build_link, status):
    refused = client.get(build_link(app, user))

    assert refused.status_code == status
    assert cache_policy(refused) == PRIVATE_AND_NEVER_STORED


def test_a_rate_limited_answer_is_not_to_be_stored(rate_limited_client):
    for _ in range(REQUESTS_ALLOWED):
        rate_limited_client.get(BROKEN_LINK)

    limited = rate_limited_client.get(BROKEN_LINK)

    assert limited.status_code == 429
    assert cache_policy(limited) == PRIVATE_AND_NEVER_STORED


def test_the_policy_is_for_feed_links_alone(client, user, auth_headers):
    status = client.get(SYNC_STATUS_URL, headers=auth_headers(user.id))

    assert status.status_code == 200
    assert cache_policy(status) is None
