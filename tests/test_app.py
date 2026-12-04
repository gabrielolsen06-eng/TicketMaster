"""Desktop app bridge and browser-mode server (the page itself is checked with Playwright by hand)."""

import json
import urllib.error
import urllib.request

import pytest

from ticket_master.app.api import Api
from ticket_master.app.main import serve


@pytest.fixture
def api(tm):
    return Api(tm)


def test_bootstrap(api):
    meta = api.bootstrap()["ok"]
    assert meta["statuses"][0] == "Backlog"
    assert "To Do" in meta["transitions"]["Backlog"]
    assert [p["key"] for p in meta["projects"]] == ["IN", "DAY", "UNI"]


def test_create_move_and_errors(api):
    t = api.create_ticket({"title": "Write essay", "project": "UNI", "due_date": "", "parent": None})["ok"]
    assert t["key"] == "UNI-1" and t["due_date"] is None
    assert "From Backlog" in api.move_ticket("UNI-1", "Done")["error"]
    assert api.move_ticket("UNI-1", "To Do")["ok"]["status"] == "To Do"


def test_blocked_needs_reason(api):
    api.create_ticket({"title": "x", "status": "In Progress"})
    assert "reason" in api.move_ticket("IN-1", "Blocked")["error"]
    assert api.move_ticket("IN-1", "Blocked", "waiting")["ok"]["status"] == "Blocked"


def test_update_ignores_unknown_fields(api):
    api.create_ticket({"title": "x"})
    t = api.update_ticket("IN-1", {"title": "y", "created_by": "hacker", "due_date": None})["ok"]
    assert t["title"] == "y" and t["created_by"] == "user"


def test_ticket_detail_has_history(api):
    api.create_ticket({"title": "x"})
    api.add_comment("IN-1", "hi")
    t = api.get_ticket("IN-1")["ok"]
    assert t["comments"][0]["body"] == "hi"
    assert t["history"][0]["action"] == "comment"


def test_undo_and_archive(api):
    api.create_ticket({"title": "x"})
    api.update_ticket("IN-1", {"priority": "High"})
    assert api.undo()["ok"]["changes"] == 1
    api.archive_ticket("IN-1")
    assert [t["key"] for t in api.list_archived()["ok"]] == ["IN-1"]
    api.restore_ticket("IN-1")
    assert api.list_archived()["ok"] == []


def test_boards_and_labels(api):
    api.create_label("exam")
    api.create_project("HOME", "Home")
    api.create_ticket({"title": "x", "labels": ["exam"], "status": "To Do"})
    assert api.create_board("Exams", {"labels": ["exam"]}, ["To Do"])["ok"]["name"] == "Exams"
    board = api.get_board("Exams")["ok"]
    assert board["columns"][0]["tickets"][0]["key"] == "IN-1"
    assert any(b["name"] == "Home" for b in api.bootstrap()["ok"]["boards"])


def _post(url, args, origin=None):
    req = urllib.request.Request(url, data=json.dumps(args).encode(), method="POST")
    if origin:
        req.add_header("Origin", origin)
    with urllib.request.urlopen(req) as r:
        return json.loads(r.read())


def test_browser_server(api):
    httpd = serve(api, 0)
    base = f"http://127.0.0.1:{httpd.server_port}"
    try:
        with urllib.request.urlopen(base + "/") as r:
            assert b"Ticket Master" in r.read()
        with urllib.request.urlopen(base + "/app.js") as r:
            assert r.headers["Content-Type"].startswith("text/javascript")
        assert _post(base + "/api/create_ticket", [{"title": "From browser"}])["ok"]["key"] == "IN-1"
        assert "error" in _post(base + "/api/move_ticket", ["IN-1", "Done"])
        with pytest.raises(urllib.error.HTTPError) as e:
            _post(base + "/api/_call", [])
        assert e.value.code == 404
        with pytest.raises(urllib.error.HTTPError) as e:
            _post(base + "/api/bootstrap", [], origin="http://evil.example")
        assert e.value.code == 403
        with pytest.raises(urllib.error.HTTPError) as e:
            urllib.request.urlopen(base + "/../pyproject.toml")
        assert e.value.code == 404
    finally:
        httpd.shutdown()
