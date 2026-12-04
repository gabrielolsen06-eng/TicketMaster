"""The bridge between the app's web page and the core.

pywebview exposes this object to JavaScript as `window.pywebview.api`; browser mode
serves the same methods over HTTP. Every method returns plain JSON-able data, and
rule errors come back as {"error": "..."} so the page can show them.
"""

from __future__ import annotations

import threading
from typing import Any, Callable

from ticket_master.core.errors import TicketMasterError
from ticket_master.core.models import PRIORITIES, STATUSES, TRANSITIONS
from ticket_master.core.service import TicketMaster

EDITABLE = {"title", "description", "project", "status", "priority", "due_date", "parent",
            "labels", "add_labels", "remove_labels", "reason"}


class Api:
    def __init__(self, tm: TicketMaster):
        self._tm = tm
        self._lock = threading.Lock()

    def _call(self, fn: Callable[[], Any]) -> Any:
        with self._lock:
            try:
                return {"ok": fn()}
            except TicketMasterError as e:
                return {"error": str(e)}

    # setup data -------------------------------------------------------
    def bootstrap(self) -> dict:
        tm = self._tm
        return self._call(lambda: {
            "statuses": STATUSES,
            "priorities": PRIORITIES,
            "transitions": {k: sorted(v) for k, v in TRANSITIONS.items()},
            "projects": [p.to_dict() for p in tm.list_projects()],
            "labels": [l.to_dict() for l in tm.list_labels()],
            "boards": tm.list_boards(),
            "today": tm.today().isoformat(),
        })

    # reading ----------------------------------------------------------
    def get_board(self, name: str) -> dict:
        return self._call(lambda: self._tm.get_board(name))

    def get_ticket(self, key: str) -> dict:
        def go():
            d = self._tm.get_ticket(key).to_dict()
            d["history"] = self._tm.get_history(d["key"], limit=30)
            return d
        return self._call(go)

    def search(self, text: str) -> dict:
        return self._call(lambda: [t.to_dict() for t in self._tm.search(text, include_archived=True)])

    def list_archived(self) -> dict:
        return self._call(lambda: [t.to_dict() for t in self._tm.list_tickets(include_archived=True)
                                   if t.archived_at])

    def history(self, limit: int = 100) -> dict:
        return self._call(lambda: self._tm.get_history(limit=limit))

    def report(self) -> dict:
        return self._call(self._tm.housekeeping_report)

    # writing ----------------------------------------------------------
    def create_ticket(self, data: dict) -> dict:
        allowed = {"title", "project", "description", "status", "priority", "labels", "due_date", "parent"}
        kw = {k: v for k, v in (data or {}).items() if k in allowed and v not in (None, "")}
        return self._call(lambda: self._tm.create_ticket(**kw).to_dict())

    def update_ticket(self, key: str, changes: dict) -> dict:
        kw = {k: v for k, v in (changes or {}).items() if k in EDITABLE}
        return self._call(lambda: self._tm.update_ticket(key, **kw).to_dict())

    def move_ticket(self, key: str, status: str, reason: str | None = None) -> dict:
        return self._call(lambda: self._tm.move_ticket(key, status, reason=reason).to_dict())

    def add_comment(self, key: str, body: str) -> dict:
        return self._call(lambda: self._tm.add_comment(key, body).to_dict())

    def archive_ticket(self, key: str) -> dict:
        return self._call(lambda: self._tm.archive_ticket(key).to_dict())

    def restore_ticket(self, key: str) -> dict:
        return self._call(lambda: self._tm.restore_ticket(key).to_dict())

    def create_project(self, key: str, name: str) -> dict:
        return self._call(lambda: self._tm.create_project(key, name).to_dict())

    def create_label(self, name: str) -> dict:
        return self._call(lambda: self._tm.create_label(name).to_dict())

    def create_board(self, name: str, filter: dict, columns: list[str]) -> dict:
        return self._call(lambda: self._tm.create_board(name, filter, columns))

    def undo(self, change_set: str | None = None, force: bool = False) -> dict:
        return self._call(lambda: self._tm.undo(change_set, force=force))

    def run_housekeeping(self) -> dict:
        return self._call(self._tm.run_housekeeping)

    @classmethod
    def method_names(cls) -> set[str]:
        return {n for n in vars(cls) if not n.startswith("_") and callable(getattr(cls, n)) and n != "method_names"}
