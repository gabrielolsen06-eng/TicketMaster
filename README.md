# Ticket Master

My day to day ticketing system: a personal, Jira-style tracker for daily tasks, projects and university work.

AI isn't built in. Instead, AI tools can use it freely through an MCP server, and they follow exactly the same rules as I do. The design spec lives in my Obsidian vault under `Ticket Master/`.

## Status

- [x] Core library (this code): SQLite storage, workflow rules, history and undo, housekeeping, backups, `tm` CLI
- [x] MCP server: 20 tools for AI, started automatically by Claude Desktop
- [x] Desktop app: boards with drag and drop, ticket editor, search, filters, undo

![Ticket Master desktop app](docs/screenshot.png)

## Quick start

Needs [uv](https://docs.astral.sh/uv/).

```bash
uv sync
uv run tm add "Revise for stats exam" -p UNI --priority High --due 2026-12-10
uv run tm list
uv run tm move UNI-1 "To Do"
uv run tm board Today
uv run tm undo
uv run tm --help
```

The database lives in `~/Library/Application Support/TicketMaster/tickets.db` on macOS. Set `TICKET_MASTER_HOME` to use another folder.

## Desktop app

```bash
uv run tm-app            # opens the app in its own window
uv run tm-app --browser  # or open the same app in your web browser
```

- **Boards:** Today, All tickets, one per project, and your own saved boards. Drag a card to change its status. Columns you can't move to are dimmed while dragging.
- **Ticket panel:** click a card to edit everything, add labels and comments, see its full history, add sub-tasks or archive it.
- **Needs attention:** overdue, due soon, stale and unsorted tickets, plus a "Tidy up now" button.
- **Activity:** every change by you, the AI or auto-tidy, each with its own Undo.
- **Shortcuts:** `N` new ticket, `/` search, `Ctrl/⌘+Z` undo, `Esc` close.
- Changes the AI makes appear when you switch back to the window (and every 30 seconds).

To get a Dock icon, you can make a tiny launcher: in Automator create an Application with a "Run Shell Script" step containing `cd ~/Developer/TicketMaster && /opt/homebrew/bin/uv run tm-app`, and save it to Applications.

## Connect Claude Desktop (MCP)

One-time setup on the Mac. After this Claude Desktop starts the server itself whenever it needs it, so there is nothing to run or keep alive.

1. Install uv if you don't have it: `brew install uv`
2. Get the code somewhere permanent and install it:
   ```bash
   git clone https://github.com/gabrielolsen06-eng/TicketMaster.git ~/Developer/TicketMaster
   cd ~/Developer/TicketMaster
   uv sync
   ```
3. Print the config for your machine:
   ```bash
   uv run tm mcp-config
   ```
4. In Claude Desktop open **Settings → Developer → Edit Config**. That opens `claude_desktop_config.json`. Paste the `ticket-master` entry inside `"mcpServers"` (create `"mcpServers": {}` if it isn't there), save, and restart Claude Desktop.
5. Ask Claude something like "What's on my Today board?" to check it works.

To update later: `git pull` in that folder. Claude Desktop picks up the new version next time it starts the server.

### What the AI can do

| Reading | Writing |
|---|---|
| `list_tickets`, `get_ticket`, `search` | `create_ticket`, `update_ticket`, `move_ticket` |
| `list_projects`, `list_labels` | `add_comment`, `archive_ticket`, `restore_ticket` |
| `list_boards`, `get_board` | `create_project`, `create_label` |
| `get_history`, `housekeeping_report` | `bulk_update`, `run_housekeeping`, `undo` |

There is no delete tool. Every AI change is logged as `ai:claude` and can be undone, and the AI's own `undo` only reverses its own changes. The server runs housekeeping when it starts, so the AI always sees tidy data.

## Using the core from Python

```python
from ticket_master import TicketMaster

tm = TicketMaster()                    # or TicketMaster(actor="ai:claude")
t = tm.create_ticket("Buy milk", project="DAY", priority="Low")
tm.move_ticket(t.key, "To Do")
tm.list_tickets(project="UNI", flags="overdue")
tm.undo()
```

## How it stays tidy and safe

- **One way in:** the app, MCP server and CLI all go through `TicketMaster`, so rules can't be skipped.
- **Statuses:** Backlog → To Do → In Progress → Done, plus Blocked (needs a reason) and Cancelled. Invalid moves are refused with a message saying what is allowed.
- **No deletes:** tickets, projects and labels are archived and can be restored.
- **History and undo:** every change records who made it (`user`, `ai:…` or `system:housekeeping`). Any change set can be undone.
- **Bulk safety:** changing more than 10 tickets at once needs a dry run first.
- **Housekeeping:** flags overdue, due soon and stale tickets, archives tickets closed for 30+ days, and suggests possible duplicates and unused labels. Runs once a day along with a backup (last 14 kept).

## Layout

```
ticket_master/
  core/service.py       the TicketMaster class: all reads and writes
  core/housekeeping.py  self-tidying and the report
  core/backup.py        daily backups
  core/db.py            connection (WAL) and migrations
  migrations/           numbered SQL files, applied automatically
  mcp/server.py         the MCP server (`tm-mcp`)
  app/                  the desktop app (`tm-app`): api.py bridge + static/ web UI
  cli.py                the `tm` command
tests/
```

## Tests

```bash
uv run pytest
```
