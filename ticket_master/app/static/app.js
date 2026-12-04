/* Ticket Master desktop app. Talks to the Python core through window.pywebview.api
   (native window) or POST /api/<method> (browser mode). */
"use strict";

const state = {
  meta: null,            // statuses, priorities, transitions, projects, labels, boards
  board: "Today",
  boardData: null,
  filterPriority: "",
  filterLabel: "",
  search: "",
  openKey: null,
};

/* ---------------------------------------------------------------- bridge */

function bridgeReady() {
  if (location.protocol !== "file:") return Promise.resolve();
  if (window.pywebview && window.pywebview.api) return Promise.resolve();
  return new Promise((resolve) => window.addEventListener("pywebviewready", resolve, { once: true }));
}

async function api(method, ...args) {
  let res;
  if (window.pywebview && window.pywebview.api) {
    res = await window.pywebview.api[method](...args);
  } else {
    const r = await fetch("/api/" + method, { method: "POST", body: JSON.stringify(args) });
    res = await r.json();
  }
  if (res && res.error) throw new Error(res.error);
  return res ? res.ok : null;
}

/* ---------------------------------------------------------------- helpers */

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const $ = (sel) => document.querySelector(sel);

function toast(message, { error = false, action = null, ms = 4500 } = {}) {
  const t = h("div", { class: "toast" + (error ? " error" : ""), role: "status" }, h("span", {}, message));
  if (action) t.append(h("button", { onclick: () => { action.run(); t.remove(); } }, action.label));
  const box = $("#toasts");
  box.append(t);
  while (box.children.length > 3) box.firstElementChild.remove();
  setTimeout(() => t.remove(), ms);
}

async function attempt(fn, success) {
  try {
    const r = await fn();
    if (success) toast(success, { action: { label: "Undo", run: undo } });
    return r;
  } catch (e) {
    toast(e.message, { error: true, ms: 7000 });
    return undefined;
  }
}

function fmtDate(iso) {
  if (!iso) return "";
  const d = new Date(iso + "T00:00:00");
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

function fmtTime(iso) {
  return new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function actorName(actor) {
  if (actor === "user") return "You";
  if (actor.startsWith("ai:")) return "AI (" + actor.slice(3) + ")";
  if (actor.startsWith("system:")) return "Auto-tidy";
  return actor;
}

/* ---------------------------------------------------------------- loading */

async function loadMeta() {
  state.meta = await api("bootstrap");
  renderSidebar();
  const pSel = $("#filter-priority");
  pSel.replaceChildren(h("option", { value: "" }, "Any priority"),
    ...state.meta.priorities.map((p) => h("option", { value: p }, p)));
  pSel.value = state.filterPriority;
  const lSel = $("#filter-label");
  lSel.replaceChildren(h("option", { value: "" }, "Any label"),
    ...state.meta.labels.map((l) => h("option", { value: l.name }, l.name)));
  lSel.value = state.filterLabel;
}

async function loadBoard() {
  const data = await attempt(() => api("get_board", state.board));
  if (!data) return;
  state.boardData = data;
  renderBoard();
  refreshBadge();
}

async function refreshAll() {
  await loadMeta();
  await loadBoard();
  if (state.search) await runSearch();
  if (state.openKey) await openTicket(state.openKey, { keepScroll: true });
}

async function refreshBadge() {
  try {
    const r = await api("report");
    const n = new Set([...r.overdue, ...r.stale]).size;
    const b = $("#report-badge");
    b.textContent = n;
    b.hidden = n === 0;
  } catch (_) { /* ignore */ }
}

/* ---------------------------------------------------------------- sidebar */

function renderSidebar() {
  const m = state.meta;
  const boardBtn = (name, label, dotColour) =>
    h("li", {}, h("button", {
      class: state.board === name ? "active" : "",
      onclick: () => selectBoard(name),
    }, dotColour !== undefined ? h("span", { class: "dot", style: dotColour ? `background:${dotColour}` : null }) : null, label));

  $("#board-list").replaceChildren(
    boardBtn("Today", "Today"),
    boardBtn("All", "All tickets"),
    ...m.boards.filter((b) => !b.builtin).map((b) => boardBtn(b.name, b.name)),
  );
  $("#project-list").replaceChildren(
    ...m.projects.map((p) => boardBtn(p.name, `${p.name}`, p.colour || "")),
  );
  $("#label-list").replaceChildren(
    ...(m.labels.length ? m.labels.map((l) => h("button", {
      class: state.filterLabel === l.name ? "active" : "",
      onclick: () => { state.filterLabel = state.filterLabel === l.name ? "" : l.name; $("#filter-label").value = state.filterLabel; renderSidebar(); renderBoard(); },
    }, l.name)) : [h("span", { class: "hint" }, "No labels yet")]),
  );
}

function selectBoard(name) {
  state.board = name;
  $("#board-title").textContent = name === "All" ? "All tickets" : name;
  clearSearch();
  renderSidebar();
  loadBoard().then(() => { $("#board").scrollLeft = 0; });
}

/* ---------------------------------------------------------------- board */

function passesFilters(t) {
  if (state.filterPriority && t.priority !== state.filterPriority) return false;
  if (state.filterLabel && !t.labels.includes(state.filterLabel)) return false;
  return true;
}

function card(t) {
  const due = t.due_date ? h("span", {
    class: "due" + (t.flags.includes("overdue") ? " overdue" : t.flags.includes("due_soon") ? " soon" : ""),
  }, (t.flags.includes("overdue") ? "Overdue · " : "Due ") + fmtDate(t.due_date)) : null;
  const el = h("article", {
    class: "card prio-" + t.priority, draggable: "true", tabindex: "0",
    dataset: { key: t.key, status: t.status },
    onclick: () => openTicket(t.key),
    onkeydown: (e) => { if (e.key === "Enter") openTicket(t.key); },
    ondragstart: (e) => onDragStart(e, t),
    ondragend: onDragEnd,
  },
    h("div", { class: "card-top" }, h("span", {}, t.key),
      t.priority !== "None" ? h("span", {}, "· " + t.priority) : null,
      t.created_by.startsWith("ai:") ? h("span", { class: "ai", title: "Created by AI" }, "AI") : null),
    h("div", { class: "card-title" }, t.title),
  );
  const meta = [due, t.flags.includes("stale") ? h("span", { class: "flag stale", title: "No change for a while" }, "Stale") : null,
    ...t.labels.map((l) => h("span", { class: "chip" }, l)),
    t.parent ? h("span", { class: "chip" }, "↳ " + t.parent) : null].filter(Boolean);
  if (meta.length) el.append(h("div", { class: "card-meta" }, meta));
  return el;
}

function renderBoard() {
  const data = state.boardData;
  if (!data) return;
  const cols = data.columns.map((col) => {
    const tickets = col.tickets.filter(passesFilters);
    const body = h("div", { class: "column-body" },
      tickets.length ? tickets.map(card) : h("div", { class: "empty-col" }, "Nothing here"));
    return h("section", {
      class: "column", dataset: { status: col.status },
      ondragover: onDragOver, ondragleave: (e) => e.currentTarget.classList.remove("drop-hover"),
      ondrop: onDrop,
    }, h("div", { class: "column-head" }, col.status, h("span", { class: "count" }, tickets.length)), body);
  });
  $("#board").replaceChildren(...cols);
}

/* drag and drop */
let dragging = null;

function onDragStart(e, t) {
  dragging = t;
  e.dataTransfer.effectAllowed = "move";
  e.dataTransfer.setData("text/plain", t.key);
  e.currentTarget.classList.add("dragging");
  const allowed = new Set(state.meta.transitions[t.status]);
  document.querySelectorAll(".column").forEach((c) => {
    const s = c.dataset.status;
    if (s === t.status) return;
    c.classList.add(allowed.has(s) ? "drop-ok" : "drop-no");
  });
}

function onDragEnd(e) {
  e.currentTarget.classList.remove("dragging");
  document.querySelectorAll(".column").forEach((c) => c.classList.remove("drop-ok", "drop-no", "drop-hover"));
  dragging = null;
}

function onDragOver(e) {
  if (!dragging) return;
  const s = e.currentTarget.dataset.status;
  if (state.meta.transitions[dragging.status].includes(s)) {
    e.preventDefault();
    e.currentTarget.classList.add("drop-hover");
  }
}

async function onDrop(e) {
  e.preventDefault();
  const t = dragging;
  const status = e.currentTarget.dataset.status;
  if (!t || status === t.status) return;
  await moveTicket(t.key, status);
}

async function moveTicket(key, status) {
  let reason = null;
  if (status === "Blocked") {
    reason = await askText("What is it waiting on?", "Moving to Blocked needs a reason. It's saved as a comment.", "e.g. Waiting for lecturer to reply");
    if (!reason) return;
  }
  const r = await attempt(() => api("move_ticket", key, status, reason), `Moved ${key} to ${status}`);
  if (r) await refreshAfterChange();
}

async function refreshAfterChange() {
  await loadBoard();
  if (state.search) await runSearch();
  if (state.openKey) await openTicket(state.openKey, { keepScroll: true });
}

/* ---------------------------------------------------------------- search */

let searchTimer = null;
function onSearchInput() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { state.search = $("#search").value.trim(); runSearch(); }, 180);
}

async function runSearch() {
  if (!state.search) return clearSearch();
  const results = await attempt(() => api("search", state.search));
  if (!results) return;
  $("#board").hidden = true;
  const box = $("#search-results");
  box.hidden = false;
  box.replaceChildren(
    h("div", { class: "hint" }, `${results.length} result${results.length === 1 ? "" : "s"} for “${state.search}”`),
    ...results.map((t) => {
      const c = card(t);
      c.draggable = false;
      c.querySelector(".card-top").append(h("span", { class: "chip" }, t.archived_at ? "Archived" : t.status));
      return c;
    }),
  );
}

function clearSearch() {
  state.search = "";
  $("#search").value = "";
  $("#search-results").hidden = true;
  $("#board").hidden = false;
}

/* ---------------------------------------------------------------- drawer */

async function openTicket(key, { keepScroll = false } = {}) {
  const t = await attempt(() => api("get_ticket", key));
  if (!t) return;
  state.openKey = t.key;
  const drawer = $("#drawer");
  const scroll = drawer.scrollTop;
  drawer.replaceChildren(...ticketView(t));
  drawer.hidden = false;
  if (keepScroll) drawer.scrollTop = scroll;
}

function closeDrawer() {
  state.openKey = null;
  $("#drawer").hidden = true;
}

async function saveField(key, changes, label) {
  const r = await attempt(() => api("update_ticket", key, changes), label);
  if (r) await refreshAfterChange();
}

function ticketView(t) {
  const m = state.meta;
  const archived = !!t.archived_at;
  const options = (values, current) => values.map((v) => h("option", { value: v, selected: v === current }, v));
  const statusOptions = [t.status, ...m.transitions[t.status]];

  const title = h("input", { class: "title-input", value: t.title, disabled: archived, "aria-label": "Title" });
  title.addEventListener("change", () => saveField(t.key, { title: title.value }, "Title updated"));

  const desc = h("textarea", { disabled: archived, placeholder: "Add a description…" }, t.description);
  desc.addEventListener("change", () => saveField(t.key, { description: desc.value }, "Description updated"));

  const status = h("select", { disabled: archived }, options(statusOptions, t.status));
  status.addEventListener("change", () => moveTicket(t.key, status.value).then(() => openTicket(t.key, { keepScroll: true })));

  const priority = h("select", { disabled: archived }, options(m.priorities, t.priority));
  priority.addEventListener("change", () => saveField(t.key, { priority: priority.value }, "Priority updated"));

  const project = h("select", { disabled: archived },
    m.projects.map((p) => h("option", { value: p.key, selected: p.key === t.project }, `${p.name} (${p.key})`)));
  project.addEventListener("change", () => saveField(t.key, { project: project.value }, "Project changed"));

  const due = h("input", { type: "date", value: t.due_date || "", disabled: archived });
  due.addEventListener("change", () => saveField(t.key, { due_date: due.value || null }, due.value ? "Due date set" : "Due date cleared"));

  const parent = h("input", { value: t.parent || "", placeholder: "e.g. UNI-3", disabled: archived });
  parent.addEventListener("change", () => saveField(t.key, { parent: parent.value.trim() || null }, "Parent updated"));

  const labels = h("div", { class: "label-picker" },
    m.labels.length ? m.labels.map((l) => {
      const on = t.labels.includes(l.name);
      return h("button", {
        class: on ? "on" : "", disabled: archived,
        onclick: () => saveField(t.key, on ? { remove_labels: [l.name] } : { add_labels: [l.name] }, on ? `Removed ${l.name}` : `Added ${l.name}`),
      }, l.name);
    }) : h("span", { class: "hint" }, "Create labels from the sidebar."));

  const commentBox = h("textarea", { placeholder: "Add a comment…" });
  const comments = (t.comments || []).map((c) =>
    h("div", { class: "comment" }, h("div", { class: "who" }, `${actorName(c.author)} · ${fmtTime(c.created_at)}`), c.body));

  const history = (t.history || []).map((r) => h("div", {},
    h("span", { class: r.actor.startsWith("ai:") ? "actor-ai" : "" }, actorName(r.actor)), " ",
    describeChange(r), h("span", { class: "muted" }, " · " + fmtTime(r.at))));

  const flags = t.flags.length ? h("span", { class: "chip" }, t.flags.join(", ").replace("_", " ")) : null;

  return [
    h("div", { class: "drawer-head" }, h("strong", {}, t.key), flags,
      archived ? h("span", { class: "chip" }, "Archived") : null,
      h("span", { class: "spacer" }),
      h("span", {}, `Created ${fmtTime(t.created_at)} by ${actorName(t.created_by)}`),
      h("button", { class: "icon-btn", title: "Close (Esc)", onclick: closeDrawer }, "×")),
    title,
    h("div", { class: "fields" },
      h("label", { class: "field" }, "Status", status),
      h("label", { class: "field" }, "Priority", priority),
      h("label", { class: "field" }, "Project", project),
      h("label", { class: "field" }, "Due date", due),
      h("div", { class: "field full" }, "Labels", labels),
      h("label", { class: "field" }, "Parent ticket", parent),
      t.subtasks && t.subtasks.length ? h("div", { class: "field" }, "Sub-tasks",
        h("div", { class: "label-picker" }, t.subtasks.map((k) => h("button", { onclick: () => openTicket(k) }, k)))) : h("span"),
      h("label", { class: "field full" }, "Description", desc),
    ),
    h("div", { class: "section-title" }, "Comments"),
    ...comments,
    h("div", { class: "comment-form" }, commentBox, h("button", {
      class: "btn small", onclick: async () => {
        if (!commentBox.value.trim()) return;
        const r = await attempt(() => api("add_comment", t.key, commentBox.value));
        if (r) openTicket(t.key, { keepScroll: true });
      },
    }, "Add")),
    h("div", { class: "section-title" }, "History"),
    h("div", { class: "history" }, history),
    h("div", { class: "drawer-foot" },
      archived
        ? h("button", { class: "btn", onclick: async () => { if (await attempt(() => api("restore_ticket", t.key), `Restored ${t.key}`)) refreshAfterChange(); } }, "Restore")
        : h("button", { class: "btn danger", onclick: async () => { if (await attempt(() => api("archive_ticket", t.key), `Archived ${t.key}`)) { closeDrawer(); refreshAfterChange(); } } }, "Archive"),
      h("button", { class: "btn", onclick: () => newTicketDialog({ parent: t.key, project: t.project }) }, "+ Sub-task")),
  ];
}

function describeChange(r) {
  const v = (x) => (x === null || x === undefined || x === "" ? "none" : String(x).length > 40 ? String(x).slice(0, 40) + "…" : x);
  switch (r.action) {
    case "create": return "created it";
    case "archive": return "archived it";
    case "restore": return "restored it";
    case "label_add": return `added label ${r.new}`;
    case "label_remove": return `removed label ${r.old}`;
    case "comment": return "commented";
    case "comment_removed": return "removed a comment";
    case "undo": return "undid a change";
    default:
      if (r.field === "description") return "edited the description";
      return `changed ${r.field.replace("_", " ")} from ${v(r.old)} to ${v(r.new)}`;
  }
}

/* ---------------------------------------------------------------- dialogs */

function openModal(...content) {
  $("#modal").replaceChildren(...content.filter((c) => c !== null && c !== undefined && c !== false));
  $("#modal-backdrop").hidden = false;
  const first = $("#modal").querySelector("input, textarea, select");
  if (first) first.focus();
}

function closeModal() {
  $("#modal-backdrop").hidden = true;
  $("#modal").replaceChildren();
}

function askText(title, hint, placeholder) {
  return new Promise((resolve) => {
    const input = h("input", { placeholder });
    const done = (v) => { closeModal(); resolve(v); };
    const form = h("form", { onsubmit: (e) => { e.preventDefault(); done(input.value.trim() || null); } },
      h("div", { style: "display:grid;gap:12px" }, h("h2", {}, title), h("div", { class: "hint" }, hint), input,
        h("div", { class: "buttons" },
          h("button", { type: "button", class: "btn", onclick: () => done(null) }, "Cancel"),
          h("button", { type: "submit", class: "btn primary" }, "OK"))));
    openModal(form);
  });
}

function currentProject() {
  const p = state.meta.projects.find((x) => x.name === state.board);
  return p ? p.key : "IN";
}

function newTicketDialog(defaults = {}) {
  const m = state.meta;
  const title = h("input", { required: true, placeholder: "What needs doing?", maxlength: 200 });
  const project = h("select", {}, m.projects.map((p) =>
    h("option", { value: p.key, selected: p.key === (defaults.project || currentProject()) }, p.name)));
  const status = h("select", {}, ["Backlog", "To Do", "In Progress"].map((s) =>
    h("option", { value: s, selected: s === (state.board === "Today" ? "To Do" : "Backlog") }, s)));
  const priority = h("select", {}, m.priorities.map((p) => h("option", { value: p, selected: p === "None" }, p)));
  const due = h("input", { type: "date" });
  const desc = h("textarea", { placeholder: "Details (optional)", rows: 3 });
  const chosen = new Set();
  const labels = h("div", { class: "label-picker" }, m.labels.map((l) => {
    const b = h("button", { type: "button", onclick: () => { chosen.has(l.name) ? chosen.delete(l.name) : chosen.add(l.name); b.classList.toggle("on"); } }, l.name);
    return b;
  }));
  const form = h("form", {
    onsubmit: async (e) => {
      e.preventDefault();
      const r = await attempt(() => api("create_ticket", {
        title: title.value, project: project.value, status: status.value, priority: priority.value,
        due_date: due.value || null, description: desc.value, labels: [...chosen], parent: defaults.parent || null,
      }));
      if (r) { closeModal(); toast(`Created ${r.key}`, { action: { label: "Undo", run: undo } }); refreshAfterChange(); }
    },
  }, h("div", { style: "display:grid;gap:12px" },
    h("h2", {}, defaults.parent ? `New sub-task of ${defaults.parent}` : "New ticket"),
    h("label", {}, "Title", title),
    h("div", { class: "row" }, h("label", {}, "Project", project), h("label", {}, "Status", status)),
    h("div", { class: "row" }, h("label", {}, "Priority", priority), h("label", {}, "Due date", due)),
    m.labels.length ? h("label", {}, "Labels", labels) : null,
    h("label", {}, "Description", desc),
    h("div", { class: "buttons" },
      h("button", { type: "button", class: "btn", onclick: closeModal }, "Cancel"),
      h("button", { type: "submit", class: "btn primary" }, "Create"))));
  openModal(form);
}

function simpleForm(titleText, fields, onSubmit) {
  const inputs = fields.map((f) => h("input", { placeholder: f.placeholder || "", maxlength: f.max || 100, required: true }));
  const form = h("form", {
    onsubmit: async (e) => { e.preventDefault(); if (await onSubmit(...inputs.map((i) => i.value.trim()))) closeModal(); },
  }, h("div", { style: "display:grid;gap:12px" }, h("h2", {}, titleText),
    ...fields.map((f, i) => h("label", {}, f.label, inputs[i], f.hint ? h("span", { class: "hint" }, f.hint) : null)),
    h("div", { class: "buttons" },
      h("button", { type: "button", class: "btn", onclick: closeModal }, "Cancel"),
      h("button", { type: "submit", class: "btn primary" }, "Create"))));
  openModal(form);
}

function newProjectDialog() {
  simpleForm("New project", [
    { label: "Name", placeholder: "e.g. Home" },
    { label: "Key", placeholder: "e.g. HOME", max: 6, hint: "2–6 letters. Used in ticket keys like HOME-1." },
  ], async (name, key) => {
    const r = await attempt(() => api("create_project", key, name), `Created project ${name}`);
    if (r) { await loadMeta(); selectBoard(r.name); }
    return r;
  });
}

function newLabelDialog() {
  simpleForm("New label", [{ label: "Name", placeholder: "e.g. exam", max: 40 }], async (name) => {
    const r = await attempt(() => api("create_label", name), `Created label ${name.toLowerCase()}`);
    if (r) await loadMeta();
    return r;
  });
}

function newBoardDialog() {
  const m = state.meta;
  const name = h("input", { required: true, placeholder: "e.g. Exams" });
  const pick = (values) => {
    const set = new Set();
    const el = h("div", { class: "label-picker" }, values.map(([v, label]) => {
      const b = h("button", { type: "button", onclick: () => { set.has(v) ? set.delete(v) : set.add(v); b.classList.toggle("on"); } }, label);
      return b;
    }));
    return { el, set };
  };
  const projects = pick(m.projects.map((p) => [p.key, p.name]));
  const labels = pick(m.labels.map((l) => [l.name, l.name]));
  const priorities = pick(m.priorities.map((p) => [p, p]));
  const form = h("form", {
    onsubmit: async (e) => {
      e.preventDefault();
      const filter = {};
      if (projects.set.size) filter.project = [...projects.set];
      if (labels.set.size) filter.labels = [...labels.set];
      if (priorities.set.size) filter.priority = [...priorities.set];
      const r = await attempt(() => api("create_board", name.value.trim(), filter, m.statuses), `Created board ${name.value.trim()}`);
      if (r) { closeModal(); await loadMeta(); selectBoard(r.name); }
    },
  }, h("div", { style: "display:grid;gap:12px" }, h("h2", {}, "New board"),
    h("div", { class: "hint" }, "A board is a saved view. Leave a group empty to include everything."),
    h("label", {}, "Name", name),
    h("label", {}, "Projects", projects.el),
    m.labels.length ? h("label", {}, "Labels", labels.el) : null,
    h("label", {}, "Priorities", priorities.el),
    h("div", { class: "buttons" },
      h("button", { type: "button", class: "btn", onclick: closeModal }, "Cancel"),
      h("button", { type: "submit", class: "btn primary" }, "Create"))));
  openModal(form);
}

async function reportDialog() {
  const r = await attempt(() => api("report"));
  if (!r) return;
  const all = new Map();
  for (const col of (state.boardData ? state.boardData.columns : [])) for (const t of col.tickets) all.set(t.key, t);
  const item = (key, extra) => h("button", { class: "report-item", onclick: () => { closeModal(); openTicket(key); } },
    h("span", { class: "key" }, key), h("span", {}, all.get(key) ? all.get(key).title : "Open ticket"), extra ? h("span", { class: "muted" }, extra) : null);
  const group = (title, keys, hint) => keys.length ? h("div", { class: "report-group" }, h("h3", {}, `${title} (${keys.length})`),
    hint ? h("div", { class: "hint" }, hint) : null, ...keys.map((k) => item(k))) : null;
  const dupes = r.suggestions.possible_duplicates;
  const nothing = !r.overdue.length && !r.due_soon.length && !r.stale.length && !r.needs_sorting.length && !dupes.length && !r.suggestions.unused_labels.length;
  openModal(
    h("h2", {}, "Needs attention"),
    nothing ? h("div", { class: "muted" }, "All tidy. Nothing needs attention right now.") : null,
    group("Overdue", r.overdue),
    group("Due soon", r.due_soon),
    group("Stale", r.stale, "In Progress or Blocked with no change for a while."),
    group("Inbox to sort", r.needs_sorting, "Sitting in Inbox for over a week. Give them a project."),
    dupes.length ? h("div", { class: "report-group" }, h("h3", {}, `Possible duplicates (${dupes.length})`),
      ...dupes.map((d) => h("div", { class: "label-picker" }, d.tickets.map((k) => h("button", { onclick: () => { closeModal(); openTicket(k); } }, k)),
        h("span", { class: "hint" }, `${Math.round(d.similarity * 100)}% similar`)))) : null,
    r.suggestions.unused_labels.length ? h("div", { class: "report-group" }, h("h3", {}, "Unused labels"),
      h("div", { class: "hint" }, r.suggestions.unused_labels.join(", "))) : null,
    h("div", { class: "buttons" },
      h("button", { class: "btn", onclick: async () => {
        const res = await attempt(() => api("run_housekeeping"));
        if (res) {
          const n = res.actions.archived.length + res.actions.moved_to_inbox.length;
          toast(n ? `Tidied ${n} ticket${n === 1 ? "" : "s"}` : "Already tidy", n ? { action: { label: "Undo", run: () => undoSet(res.actions.change_set) } } : {});
          closeModal(); refreshAfterChange();
        }
      } }, "Tidy up now"),
      h("button", { class: "btn primary", onclick: closeModal }, "Close")),
  );
}

async function historyDialog() {
  const rows = await attempt(() => api("history", 100));
  if (!rows) return;
  openModal(h("h2", {}, "Activity"),
    h("div", { class: "hint" }, "Every change, newest first. Changes by AI are highlighted."),
    h("div", { class: "history" }, rows.map((r) => h("div", {},
      h("span", { class: r.actor.startsWith("ai:") ? "actor-ai" : "" }, actorName(r.actor)), " ",
      describeChange(r), " ", h("strong", {}, r.key), h("span", { class: "muted" }, " · " + fmtTime(r.at)), " ",
      r.action !== "undo" ? h("button", { class: "btn small ghost", onclick: () => undoSet(r.change_set) }, "Undo") : null))),
    h("div", { class: "buttons" }, h("button", { class: "btn primary", onclick: closeModal }, "Close")));
}

async function archivedDialog() {
  const rows = await attempt(() => api("list_archived"));
  if (!rows) return;
  openModal(h("h2", {}, "Archived tickets"),
    rows.length ? null : h("div", { class: "muted" }, "Nothing archived."),
    ...rows.map((t) => h("button", { class: "report-item", onclick: () => { closeModal(); openTicket(t.key); } },
      h("span", { class: "key" }, t.key), h("span", {}, t.title))),
    h("div", { class: "buttons" }, h("button", { class: "btn primary", onclick: closeModal }, "Close")));
}

/* ---------------------------------------------------------------- undo */

async function undo() {
  const r = await attempt(() => api("undo", null, false));
  if (r) { toast(`Undid ${r.changes} change${r.changes === 1 ? "" : "s"}`); refreshAll(); }
}

async function undoSet(changeSet) {
  try {
    const r = await api("undo", changeSet, false);
    toast(`Undid ${r.changes} change${r.changes === 1 ? "" : "s"}`);
  } catch (e) {
    if (!/force/.test(e.message)) return toast(e.message, { error: true });
    const ok = await askText("Undo anyway?", e.message.replace(" Pass force=True to undo anyway.", "") + " Type yes to undo anyway.", "yes");
    if (!ok || ok.toLowerCase() !== "yes") return;
    if (!(await attempt(() => api("undo", changeSet, true)))) return;
    toast("Undone");
  }
  closeModal();
  refreshAll();
}

/* ---------------------------------------------------------------- wiring */

function wire() {
  $("#new-ticket").onclick = () => newTicketDialog();
  $("#undo-btn").onclick = undo;
  $("#add-project").onclick = newProjectDialog;
  $("#add-label").onclick = newLabelDialog;
  $("#add-board").onclick = newBoardDialog;
  $("#open-report").onclick = reportDialog;
  $("#open-history").onclick = historyDialog;
  $("#open-archived").onclick = archivedDialog;
  $("#search").addEventListener("input", onSearchInput);
  $("#filter-priority").onchange = (e) => { state.filterPriority = e.target.value; renderBoard(); };
  $("#filter-label").onchange = (e) => { state.filterLabel = e.target.value; renderSidebar(); renderBoard(); };
  $("#modal-backdrop").addEventListener("mousedown", (e) => { if (e.target.id === "modal-backdrop") closeModal(); });

  document.addEventListener("keydown", (e) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
    if (e.key === "Escape") {
      if (!$("#modal-backdrop").hidden) closeModal();
      else if (!$("#drawer").hidden) closeDrawer();
      else if (state.search) clearSearch();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z" && !typing) { e.preventDefault(); undo(); return; }
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "n") { e.preventDefault(); newTicketDialog(); }
    if (e.key === "/") { e.preventDefault(); $("#search").focus(); }
  });

  // Pick up changes made elsewhere (e.g. by AI over MCP) when the window regains focus.
  window.addEventListener("focus", () => { if ($("#modal-backdrop").hidden) refreshAfterChange(); });
  setInterval(() => { if (document.visibilityState === "visible" && $("#modal-backdrop").hidden && !dragging) loadBoard(); }, 30000);
}

(async function start() {
  await bridgeReady();
  wire();
  try {
    await loadMeta();
    await loadBoard();
  } catch (e) {
    toast("Couldn't load Ticket Master: " + e.message, { error: true, ms: 15000 });
  }
})();
