from app import db
from app.models import User
from app.services.calendar_service import get_user_calendar_sources


def test_calendar_settings_accept_multiple_sources(client, user, auth_headers):
    response = client.post(
        "/api/calendar/settings",
        headers=auth_headers(user.id),
        json={
            "enabled": True,
            "sources": [
                {
                    "id": "source_radicale",
                    "name": "Radicale Main",
                    "provider": "radicale",
                    "url": "https://dav.example.com/test/calendar/",
                    "username": "test@example.com",
                    "password": "app-password-1",
                    "calendar_id": "primary",
                    "enabled": True,
                },
                {
                    "id": "source_nextcloud",
                    "name": "Nextcloud",
                    "provider": "nextcloud",
                    "url": "https://cloud.example.com/remote.php/dav/calendars/test/",
                    "username": "test",
                    "password": "app-password-2",
                    "calendar_id": "personal",
                    "enabled": True,
                },
            ],
        },
    )

    assert response.status_code == 200
    body = response.get_json()
    assert body["message_key"] == "calendar.settings.updated"
    assert len(body["sources"]) == 2
    assert all("password" not in source for source in body["sources"])


def test_calendar_settings_reject_insecure_source_url(client, user, auth_headers):
    response = client.post(
        "/api/calendar/settings",
        headers=auth_headers(user.id),
        json={
            "enabled": True,
            "sources": [
                {
                    "id": "source_insecure",
                    "name": "Insecure",
                    "provider": "caldav",
                    "url": "http://example.com/caldav",
                    "username": "test",
                    "password": "secret",
                    "enabled": True,
                }
            ],
        },
    )

    assert response.status_code == 400
    body = response.get_json()
    assert body["message_key"] == "calendar.source.https_required"


def test_calendar_settings_preserve_existing_password_when_omitted(client, app, user, auth_headers):
    first_response = client.post(
        "/api/calendar/settings",
        headers=auth_headers(user.id),
        json={
            "enabled": True,
            "sources": [
                {
                    "id": "source_primary",
                    "name": "Primary",
                    "provider": "caldav",
                    "url": "https://calendar.example.com/caldav",
                    "username": "test",
                    "password": "initial-secret",
                    "calendar_id": "home",
                    "enabled": True,
                }
            ],
        },
    )

    assert first_response.status_code == 200

    second_response = client.post(
        "/api/calendar/settings",
        headers=auth_headers(user.id),
        json={
            "enabled": True,
            "sources": [
                {
                    "id": "source_primary",
                    "name": "Primary Updated",
                    "provider": "caldav",
                    "url": "https://calendar.example.com/caldav",
                    "username": "test",
                    "password": "",
                    "calendar_id": "work",
                    "enabled": True,
                }
            ],
        },
    )

    assert second_response.status_code == 200

    with app.app_context():
        saved_user = User.query.get(user.id)
        assert saved_user is not None
        sources = get_user_calendar_sources(saved_user, include_secrets=True)
        assert len(sources) == 1
        assert sources[0]["has_password"] is True
        assert sources[0]["calendar_id"] == "work"

        preferences = saved_user.preferences or {}
        stored_sources = preferences.get("calendar_sources") or []
        assert stored_sources[0]["password"]
        assert stored_sources[0]["password"] != "initial-secret"


# --- F46: ICS subscribe feed (token → public feed serves VCALENDAR) ----------

def test_feed_token_issues_url_and_serves_vcalendar(client, user, auth_headers):
    """POST /calendar/feed-token returns a feed_url whose public GET serves an
    ICS body beginning with BEGIN:VCALENDAR — the automated form of the F46
    `curl <feed_url> | head -3` acceptance check."""
    resp = client.post('/api/calendar/feed-token', headers=auth_headers(user.id))
    assert resp.status_code == 200
    body = resp.get_json()
    feed_url = body['feed_url']
    assert '/api/calendar/feed/' in feed_url

    # The feed is PUBLIC (token in the path) — no auth header needed.
    path = feed_url[feed_url.index('/api/'):]
    feed = client.get(path)
    assert feed.status_code == 200
    assert feed.mimetype == 'text/calendar'
    assert feed.get_data(as_text=True).startswith('BEGIN:VCALENDAR')


def test_feed_rejects_tampered_token(client):
    """A garbage token must not serve calendar data."""
    resp = client.get('/api/calendar/feed/not-a-real-token')
    assert resp.status_code == 401


# FIX-018: Google's CalDAV service takes OAuth only, so the preset is retired.
GOOGLE_SOURCE = {
    "id": "source_google", "name": "Google Main", "provider": "google",
    "url": "https://apidata.googleusercontent.com/caldav/v2/test@example.com/events",
    "username": "test@example.com", "password": "app-password-1", "calendar_id": "primary", "enabled": True,
}
NEXTCLOUD_SOURCE = {
    "id": "source_nextcloud", "name": "Nextcloud", "provider": "nextcloud",
    "url": "https://cloud.example.com/remote.php/dav/calendars/test/",
    "username": "test", "password": "app-password-2", "calendar_id": "personal", "enabled": True,
}
TEMPLATE_MARKS = ("{email}", "{your-email}")


def save(client, auth, sources):
    return client.post("/api/calendar/settings", headers=auth, json={"enabled": True, "sources": sources})


def store_google_source(user):
    from app.services.calendar_service import build_source_for_storage, set_user_calendar_sources
    set_user_calendar_sources(user, [build_source_for_storage(dict(GOOGLE_SOURCE), None)])
    user.calendar_enabled = True
    db.session.commit()


def test_google_is_not_offered_and_no_preset_address_needs_an_email_filled_in(client, user, auth_headers):
    providers = client.get("/api/calendar/providers", headers=auth_headers(user.id)).get_json()["providers"]
    assert [provider["id"] for provider in providers] == ["nextcloud", "baikal", "radicale", "caldav"]
    assert not any(provider["requires_oauth"] for provider in providers)
    assert not any(mark in provider["default_url"] for provider in providers for mark in TEMPLATE_MARKS)


def test_a_new_google_source_is_refused_and_nothing_is_stored(client, user, auth_headers):
    response = save(client, auth_headers(user.id), [GOOGLE_SOURCE, NEXTCLOUD_SOURCE])
    assert response.status_code == 400
    assert response.get_json()["message_key"] == "calendar.source.invalid_provider"
    assert response.get_json()["source_id"] == "source_google"
    assert get_user_calendar_sources(db.session.get(User, user.id), include_secrets=False) == []


def test_a_google_source_saved_earlier_is_kept_through_a_save_and_can_be_removed(client, user, auth_headers):
    auth = auth_headers(user.id)
    store_google_source(user)
    kept = {key: value for key, value in GOOGLE_SOURCE.items() if key != "password"}

    response = save(client, auth, [kept, NEXTCLOUD_SOURCE])
    assert response.status_code == 200, response.get_json()
    stored = get_user_calendar_sources(db.session.get(User, user.id), include_secrets=False)
    assert [(source["id"], source["provider"], source["url"]) for source in stored] == [
        ("source_google", "google", GOOGLE_SOURCE["url"]), ("source_nextcloud", "nextcloud", NEXTCLOUD_SOURCE["url"])]

    removed = save(client, auth, [{key: value for key, value in NEXTCLOUD_SOURCE.items() if key != "password"}])
    assert removed.status_code == 200, removed.get_json()
    assert [source["id"] for source in get_user_calendar_sources(db.session.get(User, user.id), include_secrets=False)] == [
        "source_nextcloud"]


def test_another_source_cannot_be_switched_to_google(client, user, auth_headers):
    auth = auth_headers(user.id)
    assert save(client, auth, [NEXTCLOUD_SOURCE]).status_code == 200
    switched = {**NEXTCLOUD_SOURCE, "provider": "google"}
    assert save(client, auth, [switched]).get_json()["message_key"] == "calendar.source.invalid_provider"
