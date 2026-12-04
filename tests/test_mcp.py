"""End-to-end tests through a real MCP client connected in-process."""

import json

import anyio
import pytest
from mcp import Client

from ticket_master import TicketMaster
from ticket_master.mcp.server import build_server


@pytest.fixture
def tm(tmp_path, clock):
    t = TicketMaster(tmp_path / "tickets.db", clock=clock)
    yield t
    t.close()


def run(tm, steps):
    """Connect a client, run steps(client) and return its result."""
    async def main():
        async with Client(build_server(tm)) as client:
            return await steps(client)
    return anyio.run(main)


def data(result):
    assert not result.is_error, result.content[0].text
    if result.structured_content is not None:
        return result.structured_content
    return json.loads(result.content[0].text)


def error(result):
    assert result.is_error
    return result.content[0].text


def test_lists_expected_tools(tm):
    names = run(tm, lambda c: c.list_tools())
    names = {t.name for t in names.tools}
    assert {"list_tickets", "get_ticket", "create_ticket", "update_ticket", "move_ticket",
            "add_comment", "archive_ticket", "restore_ticket", "undo", "bulk_update",
            "housekeeping_report", "get_board"} <= names
    assert not [n for n in names if "delete" in n]


def test_read_tools_marked_read_only(tm):
    tools = {t.name: t for t in run(tm, lambda c: c.list_tools()).tools}
    assert tools["list_tickets"].annotations.read_only_hint is True
    assert tools["create_ticket"].annotations.read_only_hint is False


def test_create_and_read_logged_as_ai(tm):
    async def steps(c):
        created = data(await c.call_tool("create_ticket", {"title": "Revise stats", "project": "UNI", "priority": "High"}))
        got = data(await c.call_tool("get_ticket", {"key": created["key"]}))
        return created, got
    created, got = run(tm, steps)
    assert created["key"] == "UNI-1"
    assert got["created_by"] == "ai:claude"
    assert got["history"][0]["actor"] == "ai:claude"


def test_rules_return_helpful_errors(tm):
    async def steps(c):
        await c.call_tool("create_ticket", {"title": "x"})
        bad_move = error(await c.call_tool("move_ticket", {"key": "IN-1", "status": "Done"}))
        no_reason = error(await c.call_tool("move_ticket", {"key": "IN-1", "status": "Blocked"}))
        bad_label = error(await c.call_tool("update_ticket", {"key": "IN-1", "add_labels": ["nope"]}))
        return bad_move, no_reason, bad_label
    bad_move, no_reason, bad_label = run(tm, steps)
    assert "From Backlog you can move to" in bad_move
    assert "From Backlog" in no_reason
    assert "create_label" in bad_label


def test_update_partial_and_clear(tm):
    tm.create_ticket("x", due_date="2026-12-01", priority="Low")
    async def steps(c):
        return data(await c.call_tool("update_ticket", {"key": "IN-1", "title": "y", "due_date": ""}))
    t = run(tm, steps)
    assert (t["title"], t["due_date"], t["priority"]) == ("y", None, "Low")


def test_ai_undo_does_not_touch_user_changes(tm):
    t = tm.create_ticket("mine")
    async def steps(c):
        await c.call_tool("update_ticket", {"key": t.key, "priority": "High"})
        await c.call_tool("undo", {})
    tm.update_ticket(t.key, title="still mine")
    run(tm, steps)
    got = tm.get_ticket(t.key)
    assert (got.title, got.priority) == ("still mine", "None")


def test_bulk_needs_dry_run(tm):
    keys = [tm.create_ticket(f"t{i}").key for i in range(11)]
    async def steps(c):
        refused = error(await c.call_tool("bulk_update", {"keys": keys, "priority": "Low"}))
        plan = data(await c.call_tool("bulk_update", {"keys": keys, "priority": "Low", "dry_run": True}))
        done = data(await c.call_tool("bulk_update", {"keys": keys, "priority": "Low", "confirm": plan["confirm"]}))
        return refused, done
    refused, done = run(tm, steps)
    assert "dry_run" in refused
    assert done["count"] == 11
    assert all(tm.get_ticket(k).priority == "Low" for k in keys)


def test_board_and_report(tm):
    tm.create_ticket("due", due_date="2026-11-25", status="To Do")
    async def steps(c):
        board = data(await c.call_tool("get_board", {"name": "Today"}))
        report = data(await c.call_tool("housekeeping_report", {}))
        return board, report
    board, report = run(tm, steps)
    todo = next(col for col in board["columns"] if col["status"] == "To Do")
    assert todo["tickets"][0]["key"] == "IN-1"
    assert report["overdue"] == ["IN-1"]


def test_list_filters(tm):
    tm.create_label("exam")
    tm.create_ticket("a", project="UNI", labels=["exam"])
    tm.create_ticket("b", project="DAY")
    async def steps(c):
        return data(await c.call_tool("list_tickets", {"labels": ["exam"]}))
    res = run(tm, steps)
    assert res["count"] == 1 and res["tickets"][0]["key"] == "UNI-1"


def test_server_start_runs_daily_maintenance(tm):
    build_server(tm)
    assert tm._get_meta("last_housekeeping") is not None


def test_mcp_config_points_at_this_install(tmp_path):
    from ticket_master.cli import mcp_config
    cfg = mcp_config(str(tmp_path / "t.db"))["mcpServers"]["ticket-master"]
    assert cfg["args"][-1] == "tm-mcp"
    assert cfg["env"]["TICKET_MASTER_DB"].endswith("t.db")
