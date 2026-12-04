"""Ticket Master MCP server.

Claude Desktop (or any MCP client) starts this over stdio when it needs it, so
there is nothing to run or keep alive. Every tool calls the same core as the app
and CLI, so the same rules apply, and every change is logged as the AI actor and
can be undone. See "04 MCP server" in the Obsidian spec.
"""

from __future__ import annotations

import os
import threading
from typing import Annotated, Any, Callable, TypeVar

from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from mcp.types import ToolAnnotations
from pydantic import Field

from ticket_master.core.errors import TicketMasterError
from ticket_master.core.models import PRIORITIES, STATUSES
from ticket_master.core.service import _UNSET, TicketMaster

T = TypeVar("T")

INSTRUCTIONS = f"""\
Ticket Master is the user's personal ticket system for daily tasks, projects and university work.

How it works:
- Tickets live in projects (list_projects). Keys look like UNI-12. New tickets default to the Inbox (IN).
- Statuses: {", ".join(STATUSES)}. Only some moves are allowed; an error tells you which.
  Moving to Blocked needs a `reason`.
- Priorities: {", ".join(PRIORITIES)}.
- Labels must exist before use (list_labels, create_label).
- Nothing can be deleted; archive_ticket hides a ticket and restore_ticket brings it back.
- Every change you make is logged under your name and can be reversed with `undo`.
- Changing more than 10 tickets at once: call bulk_update with dry_run=true, show the plan, then
  call it again with the `confirm` token.
- Start with housekeeping_report or get_board("Today") to see what needs attention.
- Leave a short comment (add_comment) when you change a ticket for a non-obvious reason.
"""

READ = ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True, open_world_hint=False)
WRITE = ToolAnnotations(read_only_hint=False, destructive_hint=False, idempotent_hint=False, open_world_hint=False)

Keys = Annotated[list[str] | None, Field(description="Match any of these values.")]


def build_server(tm: TicketMaster | None = None) -> MCPServer:
    """Create the server. Pass a TicketMaster for tests; otherwise the default database is used."""
    actor = os.environ.get("TICKET_MASTER_ACTOR", "ai:claude")
    if tm is None:
        tm = TicketMaster(os.environ.get("TICKET_MASTER_DB") or None, actor=actor)
    elif tm.actor == "user":
        tm = tm.as_actor(actor)
    lock = threading.Lock()  # tools run in worker threads; the core uses one connection

    def call(fn: Callable[[], T]) -> T:
        with lock:
            try:
                return fn()
            except TicketMasterError as e:
                raise ToolError(str(e)) from None

    # Tidy up as soon as the server starts, so the AI always sees clean data.
    call(tm.run_daily_maintenance)

    server = MCPServer("Ticket Master", instructions=INSTRUCTIONS, version="0.2.0")

    def opt(v: Any) -> Any:
        return _UNSET if v is None else v

    # ------------------------------------------------------------- reading

    @server.tool(annotations=READ)
    def list_tickets(
        project: Keys = None,
        status: Keys = None,
        priority: Keys = None,
        labels: Keys = None,
        text: Annotated[str | None, Field(description="Search titles, descriptions, keys and comments.")] = None,
        due_before: Annotated[str | None, Field(description="YYYY-MM-DD, inclusive.")] = None,
        due_after: Annotated[str | None, Field(description="YYYY-MM-DD, inclusive.")] = None,
        flags: Annotated[list[str] | None, Field(description="overdue, due_soon or stale.")] = None,
        parent: Annotated[str | None, Field(description="Only sub-tasks of this ticket key.")] = None,
        include_closed: bool = True,
        include_archived: bool = False,
        limit: int = 100,
    ) -> dict[str, Any]:
        """Find tickets. Sorted by priority (Urgent first), then due date."""
        ts = call(lambda: tm.list_tickets(
            project=project, status=status, priority=priority, labels=labels, text=text,
            due_before=due_before, due_after=due_after, flags=flags, parent=parent,
            include_closed=include_closed, include_archived=include_archived, limit=limit,
        ))
        return {"count": len(ts), "tickets": [t.to_dict() for t in ts]}

    @server.tool(annotations=READ)
    def get_ticket(key: str) -> dict[str, Any]:
        """One ticket in full, with comments, sub-tasks and its recent history."""
        def go():
            d = tm.get_ticket(key).to_dict()
            d["history"] = tm.get_history(d["key"], limit=20)
            return d
        return call(go)

    @server.tool(annotations=READ)
    def search(text: str, include_archived: bool = False, limit: int = 50) -> dict[str, Any]:
        """Free text search over ticket keys, titles, descriptions and comments."""
        ts = call(lambda: tm.search(text, include_archived=include_archived, limit=limit))
        return {"count": len(ts), "tickets": [t.to_dict() for t in ts]}

    @server.tool(annotations=READ)
    def list_projects(include_archived: bool = False) -> dict[str, Any]:
        """All projects, with the key used in ticket keys."""
        return {"projects": [p.to_dict() for p in call(lambda: tm.list_projects(include_archived))]}

    @server.tool(annotations=READ)
    def list_labels(include_archived: bool = False) -> dict[str, Any]:
        """All labels that can be put on tickets."""
        return {"labels": [l.to_dict() for l in call(lambda: tm.list_labels(include_archived))]}

    @server.tool(annotations=READ)
    def list_boards() -> dict[str, Any]:
        """Boards: All, Today, one per project, and custom boards."""
        return {"boards": call(tm.list_boards)}

    @server.tool(annotations=READ)
    def get_board(name: str = "Today") -> dict[str, Any]:
        """A board's columns (statuses) with the tickets in each. 'Today' shows what needs attention now."""
        return call(lambda: tm.get_board(name))

    @server.tool(annotations=READ)
    def get_history(
        key: Annotated[str | None, Field(description="Ticket, project or label key. Omit for everything.")] = None,
        actor: Annotated[str | None, Field(description="e.g. 'user', 'ai', 'system'. Prefix match.")] = None,
        limit: int = 50,
    ) -> dict[str, Any]:
        """Recent changes, newest first. Each has a change_set id that `undo` accepts."""
        return {"history": call(lambda: tm.get_history(key, limit=limit, actor=actor))}

    @server.tool(annotations=READ)
    def housekeeping_report() -> dict[str, Any]:
        """What needs attention: overdue, due soon, stale, Inbox items to sort, possible duplicates, unused labels."""
        return call(tm.housekeeping_report)

    # ------------------------------------------------------------- writing

    @server.tool(annotations=WRITE)
    def create_ticket(
        title: str,
        project: Annotated[str, Field(description="Project key, e.g. UNI. Defaults to Inbox.")] = "IN",
        description: str = "",
        status: Annotated[str, Field(description="Backlog, To Do or In Progress.")] = "Backlog",
        priority: str = "None",
        labels: list[str] | None = None,
        due_date: Annotated[str | None, Field(description="YYYY-MM-DD")] = None,
        parent: Annotated[str | None, Field(description="Parent ticket key, to make this a sub-task.")] = None,
    ) -> dict[str, Any]:
        """Create a ticket."""
        return call(lambda: tm.create_ticket(
            title, project=project, description=description, status=status, priority=priority,
            labels=labels or [], due_date=due_date, parent=parent,
        ).to_dict())

    @server.tool(annotations=WRITE)
    def update_ticket(
        key: str,
        title: str | None = None,
        description: str | None = None,
        project: str | None = None,
        status: str | None = None,
        priority: str | None = None,
        due_date: Annotated[str | None, Field(description="YYYY-MM-DD, or \"\" to clear.")] = None,
        parent: Annotated[str | None, Field(description="Parent key, or \"\" to clear.")] = None,
        labels: Annotated[list[str] | None, Field(description="Replaces all labels.")] = None,
        add_labels: list[str] | None = None,
        remove_labels: list[str] | None = None,
        reason: Annotated[str | None, Field(description="Required when moving to Blocked.")] = None,
    ) -> dict[str, Any]:
        """Change any fields of a ticket in one go. Leave a field out to keep it as it is."""
        return call(lambda: tm.update_ticket(
            key, title=opt(title), description=opt(description), project=opt(project),
            status=opt(status), priority=opt(priority), due_date=opt(due_date), parent=opt(parent),
            labels=opt(labels), add_labels=add_labels or [], remove_labels=remove_labels or [],
            reason=reason,
        ).to_dict())

    @server.tool(annotations=WRITE)
    def move_ticket(
        key: str,
        status: str,
        reason: Annotated[str | None, Field(description="Required when moving to Blocked.")] = None,
    ) -> dict[str, Any]:
        """Change a ticket's status. If the move isn't allowed, the error lists the moves that are."""
        return call(lambda: tm.move_ticket(key, status, reason=reason).to_dict())

    @server.tool(annotations=WRITE)
    def add_comment(key: str, body: str) -> dict[str, Any]:
        """Add a comment to a ticket, e.g. to explain a change you made."""
        return call(lambda: tm.add_comment(key, body).to_dict())

    @server.tool(annotations=WRITE)
    def archive_ticket(key: str) -> dict[str, Any]:
        """Hide a ticket. Nothing is deleted; restore_ticket brings it back."""
        return call(lambda: tm.archive_ticket(key).to_dict())

    @server.tool(annotations=WRITE)
    def restore_ticket(key: str) -> dict[str, Any]:
        """Bring back an archived ticket."""
        return call(lambda: tm.restore_ticket(key).to_dict())

    @server.tool(annotations=WRITE)
    def create_project(
        key: Annotated[str, Field(description="2 to 6 letters, e.g. HOME.")],
        name: str,
        description: str = "",
    ) -> dict[str, Any]:
        """Create a project."""
        return call(lambda: tm.create_project(key, name, description).to_dict())

    @server.tool(annotations=WRITE)
    def create_label(name: str, colour: str | None = None) -> dict[str, Any]:
        """Create a label (lowercase)."""
        return call(lambda: tm.create_label(name, colour).to_dict())

    @server.tool(annotations=WRITE)
    def bulk_update(
        keys: list[str],
        dry_run: bool = False,
        confirm: Annotated[str | None, Field(description="Token from the dry run. Needed for more than 10 tickets.")] = None,
        project: str | None = None,
        status: str | None = None,
        priority: str | None = None,
        due_date: str | None = None,
        add_labels: list[str] | None = None,
        remove_labels: list[str] | None = None,
        reason: str | None = None,
    ) -> dict[str, Any]:
        """Apply the same change to many tickets at once, undoable as one change set.

        For more than 10 tickets, call with dry_run=true first, check the plan with the user,
        then call again with the confirm token.
        """
        changes = {k: v for k, v in dict(
            project=project, status=status, priority=priority, due_date=due_date,
            add_labels=add_labels, remove_labels=remove_labels, reason=reason,
        ).items() if v is not None}
        return call(lambda: tm.bulk_update(keys, dry_run=dry_run, confirm=confirm, **changes))

    @server.tool(annotations=WRITE)
    def run_housekeeping() -> dict[str, Any]:
        """Tidy up now (archive old closed tickets, move strays to Inbox) and return the report."""
        return call(tm.run_housekeeping)

    @server.tool(annotations=WRITE)
    def undo(
        change_set: Annotated[str | None, Field(description="From get_history. Omit to undo your own latest change.")] = None,
        force: Annotated[bool, Field(description="Undo even if a later change touched the same fields.")] = False,
    ) -> dict[str, Any]:
        """Reverse a change set. The undo can itself be undone."""
        return call(lambda: tm.undo(change_set, force=force))

    return server


def main() -> None:
    build_server().run("stdio")


if __name__ == "__main__":
    main()
