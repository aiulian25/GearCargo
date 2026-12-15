"""A clock for `request_spacing` that moves only when a test moves it."""
from app.services import request_spacing

START_MILLISECONDS = 1_800_000_000_000


class StoppedClock:
    def __init__(self):
        self.milliseconds = START_MILLISECONDS

    def __call__(self):
        return self.milliseconds

    def advance(self, milliseconds):
        self.milliseconds += milliseconds

    def set_back(self, milliseconds):
        self.milliseconds -= milliseconds


def stop_the_clock(monkeypatch):
    clock = StoppedClock()
    monkeypatch.setattr(request_spacing, '_now_milliseconds', clock)
    return clock
