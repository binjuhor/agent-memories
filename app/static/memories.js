import { element } from "./dom.js";
import { plainText, renderMarkdown } from "./markdown.js";

const PAGE_SIZE = 50;
const TOKEN_KEY = "claude-mem-token";
const FILTER_IDS = ["q", "kind", "tool", "machine", "before"];

const $ = (id) => document.getElementById(id);
const number = new Intl.NumberFormat();
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

const state = {
  trashed: false,
  project: "",
  offset: 0,
  total: 0,
  items: [],
  projects: [],
  selected: new Set(),
  allMatching: false,
  busy: false,
};
let latestLoad = 0;

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(path, body) {
  const response = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${sessionStorage.getItem(TOKEN_KEY)}`,
      ...(body && { "Content-Type": "application/json" }),
    },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) {
    const { detail } = await response.json().catch(() => ({}));
    throw new ApiError(response.status, typeof detail === "string" ? detail : `Request failed (${response.status})`);
  }
  return response.json();
}

function currentFilter() {
  const filter = { trashed: state.trashed };
  if (state.project) filter.project = state.project;
  for (const id of FILTER_IDS) {
    const value = $(id).value;
    if (value) filter[id] = value;
  }
  return filter;
}

function plural(count) {
  return `${number.format(count)} ${count === 1 ? "memory" : "memories"}`;
}

function showStatus(message, isError = false) {
  $("status").textContent = message;
  $("status").classList.toggle("error", isError);
}

function showLogin(message = "") {
  latestLoad++;
  sessionStorage.removeItem(TOKEN_KEY);
  for (const id of ["confirm", "merge-dialog"]) if ($(id).open) $(id).close();
  $("list").replaceChildren();
  $("app").hidden = true;
  $("login").hidden = false;
  $("login-error").textContent = message;
  $("token").focus();
}

function handleError(error) {
  if (error.status === 401) showLogin("That token was not accepted.");
  else showStatus(error.message, true);
}

function renderSelect(id, label, facets) {
  const select = $(id);
  const previous = select.value;
  const options = facets.map(({ value, count }) => new Option(`${value} (${number.format(count)})`, value));
  // Keep an active filter visible even when its last matching row is gone.
  if (previous && !facets.some(({ value }) => value === previous)) options.push(new Option(`${previous} (0)`, previous));
  select.replaceChildren(new Option(label, ""), ...options);
  select.value = previous;
}

function renderProjects() {
  const term = $("project-search").value.trim().toLowerCase();
  const total = state.projects.reduce((sum, { count }) => sum + count, 0);
  const rows = [
    { value: "", label: "All projects", count: total },
    ...state.projects.filter(({ value }) => value.toLowerCase().includes(term)),
  ];
  $("projects").replaceChildren(...rows.map(({ value, label = value, count }) => {
    const button = element("button", { type: "button", title: label },
      element("b", { textContent: label }),
      element("span", { textContent: number.format(count) }));
    button.setAttribute("aria-pressed", String(value === state.project));
    button.addEventListener("click", () => {
      state.project = value;
      renderProjects();
      reload();
    });
    return element("li", {}, button);
  }));
  renderMergeButton();
}

function renderMergeButton() {
  const isListed = state.projects.some(({ value }) => value === state.project);
  $("merge").hidden = state.trashed || !isListed || state.projects.length < 2;
  $("merge").disabled = state.busy;
}

function renderMemory(memory) {
  const [firstLine] = memory.content.split(/ \| |\n/, 1);
  const plain = plainText(firstLine);
  const title = plain.length > 160 ? `${plain.slice(0, 160)}…` : plain;
  const content = element("div", { className: "content" });
  const details = element("details", {}, element("summary", { textContent: title || "(empty)" }), content);
  // Formatting waits until a memory is opened, which keeps pages of long memories fast.
  details.addEventListener("toggle", () => content.append(...renderMarkdown(memory.content)), { once: true });
  const checkbox = element("input", {
    type: "checkbox",
    checked: state.allMatching || state.selected.has(memory.id),
    ariaLabel: `Select ${title}`,
  });
  const row = element("li", { className: checkbox.checked ? "selected" : "" },
    checkbox,
    element("div", {},
      details,
      element("div", {
        className: "meta",
        textContent: [
          memory.project,
          memory.kind,
          memory.tool,
          memory.machine,
          memory.created_at && dateTime.format(new Date(memory.created_at)),
          `${number.format(memory.content.length)} characters`,
        ].filter(Boolean).join(" · "),
      })));
  checkbox.addEventListener("change", () => {
    if (state.allMatching) {
      // Unticking one row narrows the selection back to the rest of this page.
      state.allMatching = false;
      state.selected = new Set(state.items.map(({ id }) => id));
    }
    if (checkbox.checked) state.selected.add(memory.id);
    else state.selected.delete(memory.id);
    row.classList.toggle("selected", checkbox.checked);
    renderToolbar();
  });
  return row;
}

function renderToolbar() {
  const count = state.allMatching ? state.total : state.selected.size;
  const pageSelected = state.items.length > 0 && (state.allMatching || state.selected.size === state.items.length);
  $("select-page").checked = pageSelected;
  $("select-page").indeterminate = count > 0 && !pageSelected;
  $("select-page").disabled = state.busy || state.items.length === 0;
  $("selection").textContent = count ? `${plural(count)} selected` : `${plural(state.total)} found`;
  $("select-matching").hidden = !pageSelected || state.allMatching || state.total <= state.items.length;
  $("select-matching").textContent = `Select all ${number.format(state.total)} matching`;
  $("restore").hidden = !state.trashed;
  $("restore").disabled = state.busy || !count;
  $("remove").textContent = state.trashed ? "Delete permanently" : "Move to trash";
  $("remove").disabled = state.busy || !count;
  renderMergeButton();
}

/** Pages to link to: first, last and those around the current one. A null marks skipped pages. */
function visiblePages(page, pages) {
  if (pages <= 7) return Array.from({ length: pages }, (_, index) => index + 1);
  // Near either end the window widens, so the row keeps the same number of slots.
  const start = page <= 4 ? 2 : Math.min(page - 1, pages - 4);
  const end = page >= pages - 3 ? pages - 1 : Math.max(page + 1, 5);
  const middle = Array.from({ length: end - start + 1 }, (_, index) => start + index);
  return [1, ...(start > 2 ? [null] : []), ...middle, ...(end < pages - 1 ? [null] : []), pages];
}

function renderPages(page, pages) {
  const hadFocus = $("pages").contains(document.activeElement);
  $("pages").replaceChildren(...visiblePages(page, pages).map((target) => {
    if (target === null) return element("li", { textContent: "…", ariaHidden: "true" });
    const button = element("button", {
      type: "button", textContent: number.format(target), ariaLabel: `Page ${number.format(target)}`,
    });
    if (target === page) button.setAttribute("aria-current", "page");
    button.addEventListener("click", () => goToPage(target));
    return element("li", {}, button);
  }));
  // The clicked button was just replaced, so keyboard users continue from the current page.
  if (hadFocus) $("pages").querySelector("[aria-current]").focus({ preventScroll: true });
}

function renderList() {
  $("list").replaceChildren(...state.items.map(renderMemory));
  const pages = Math.max(1, Math.ceil(state.total / PAGE_SIZE));
  const page = state.offset / PAGE_SIZE + 1;
  renderPages(page, pages);
  $("prev").disabled = page <= 1;
  $("next").disabled = page >= pages;
  renderToolbar();
}

function setSelection({ allMatching = false, ids = [] } = {}) {
  state.allMatching = allMatching;
  state.selected = new Set(ids);
}

async function loadMemories() {
  const load = ++latestLoad;
  // Selection never outlives the rows it was made on. Actions stay off until the new rows arrive.
  setSelection();
  state.busy = true;
  renderToolbar();
  const params = new URLSearchParams({
    ...currentFilter(), sort: $("sort").value, limit: PAGE_SIZE, offset: state.offset,
  });
  try {
    const { total, items } = await api(`/memories?${params}`);
    if (load !== latestLoad) return;
    if (!items.length && total) {
      state.offset = Math.floor((total - 1) / PAGE_SIZE) * PAGE_SIZE;
      return loadMemories();
    }
    Object.assign(state, { total, items, busy: false });
    renderList();
    showStatus(total ? "" : state.trashed ? "Nothing in the trash matches." : "No memories match these filters.");
  } catch (error) {
    if (load !== latestLoad) return;
    Object.assign(state, { total: 0, items: [], busy: false });
    renderList();
    handleError(error);
  }
}

async function loadFacets() {
  const trashed = state.trashed;
  const facets = await api(`/memories/facets?trashed=${trashed}`);
  if (trashed !== state.trashed) return;
  state.projects = facets.project;
  renderProjects();
  renderSelect("kind", "All kinds", facets.kind);
  renderSelect("tool", "All tools", facets.tool ?? []); // Missing until an updated API is restarted.
  renderSelect("machine", "All machines", facets.machine);
  $("count-active").textContent = number.format(facets.totals.active);
  $("count-trash").textContent = number.format(facets.totals.trashed);
}

function reload() {
  state.offset = 0;
  return loadMemories();
}

function setView(trashed) {
  state.trashed = trashed;
  $("view-active").setAttribute("aria-current", String(!trashed));
  $("view-trash").setAttribute("aria-current", String(trashed));
  loadFacets().catch(handleError);
  return reload();
}

function confirmAction(title, body, okLabel) {
  const dialog = $("confirm");
  $("confirm-title").textContent = title;
  $("confirm-body").textContent = body;
  $("confirm-ok").textContent = okLabel;
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "ok"), { once: true });
  });
}

function describeFilter(filter) {
  const parts = [
    filter.project && `project "${filter.project}"`,
    filter.kind && `kind "${filter.kind}"`,
    filter.tool && `tool "${filter.tool}"`,
    filter.machine && `machine "${filter.machine}"`,
    filter.before && `created before ${filter.before}`,
    filter.q && `containing "${filter.q}"`,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "every project, with no filters";
}

async function runBulk(action) {
  // Capture the target before the dialog opens, so what is confirmed is exactly what is sent.
  const filter = currentFilter();
  const count = state.allMatching ? state.total : state.selected.size;
  const target = state.allMatching ? { filter, expected_count: count } : { ids: [...state.selected] };
  const scope = state.allMatching ? `Applies to: ${describeFilter(filter)}. ` : "";

  if (action === "purge" && !await confirmAction(
    `Permanently delete ${plural(count)}?`, `${scope}This cannot be undone.`, "Delete permanently")) return;
  if (action === "trash" && state.allMatching && !await confirmAction(
    `Move ${plural(count)} to trash?`, `${scope}You can restore them from Trash.`, "Move to trash")) return;

  state.busy = true;
  renderToolbar();
  try {
    const { affected } = await api("/memories/bulk", { action, ...target });
    await Promise.all([loadMemories(), loadFacets()]);
    const outcome = { trash: "moved to trash", restore: "restored", purge: "permanently deleted" }[action];
    showStatus(`${plural(affected)} ${outcome}.`);
  } catch (error) {
    if (error.status === 409) await Promise.all([loadMemories(), loadFacets()]).catch(() => {});
    state.busy = false;
    renderToolbar();
    handleError(error);
  }
}

/** Asks which project to merge into. Resolves to its name, or "" when cancelled. */
function chooseMergeTarget({ value: source, count }) {
  const dialog = $("merge-dialog");
  const targets = state.projects
    .filter(({ value }) => value !== source)
    .sort((a, b) => a.value.localeCompare(b.value));
  $("merge-title").textContent = `Merge "${source}" into another project?`;
  $("merge-body").textContent = `Moves ${plural(count)}, plus any in the trash. This cannot be undone here. `
    + `Sessions from a folder still named "${source}" will keep syncing under that name.`;
  $("merge-target").replaceChildren(
    new Option("Choose a project", ""),
    ...targets.map(({ value, count: size }) => new Option(`${value} (${number.format(size)})`, value)),
  );
  $("merge-ok").disabled = true;
  dialog.returnValue = "";
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      resolve(dialog.returnValue === "ok" ? $("merge-target").value : "");
    }, { once: true });
  });
}

async function runMerge() {
  // Capture the source before the dialog opens, so what is confirmed is exactly what is sent.
  const source = state.projects.find(({ value }) => value === state.project);
  if (!source) return;
  const target = await chooseMergeTarget(source);
  if (!target) return;

  state.busy = true;
  renderToolbar();
  try {
    const result = await api("/memories/merge", { source: source.value, target, expected_count: source.count });
    state.project = target;
    await Promise.all([reload(), loadFacets()]);
    const trashed = result.moved_trashed ? ` ${plural(result.moved_trashed)} in the trash moved too.` : "";
    showStatus(`${plural(result.moved)} moved from "${source.value}" to "${target}".${trashed}`);
  } catch (error) {
    if (error.status === 404 || error.status === 409) {
      await Promise.all([loadMemories(), loadFacets()]).catch(() => {});
    }
    state.busy = false;
    renderToolbar();
    handleError(error);
  }
}

async function start() {
  try {
    await loadFacets();
  } catch (error) {
    showLogin(error.status === 401 ? "That token was not accepted." : error.message);
    return;
  }
  $("login").hidden = true;
  $("app").hidden = false;
  await setView(false);
}

function onFilterChange() {
  reload();
}

let searchTimer;
$("q").addEventListener("input", () => {
  // Block actions right away: the rows on screen no longer match the filter.
  latestLoad++;
  state.busy = true;
  renderToolbar();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(onFilterChange, 300);
});
for (const id of ["kind", "tool", "machine", "before", "sort"]) $(id).addEventListener("change", onFilterChange);
// Browsers often open the calendar only from its small icon, so open it from anywhere in the field.
$("before").addEventListener("click", () => $("before").showPicker?.());
$("before-preset").addEventListener("change", (event) => {
  const now = new Date();
  // Date inputs read valueAsDate in UTC, so build the local calendar day there.
  $("before").valueAsDate = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() - event.target.value));
  // The date field shows the result; resetting lets the same choice be picked again.
  event.target.value = "";
  onFilterChange();
});
$("filters").addEventListener("submit", (event) => event.preventDefault());
$("clear").addEventListener("click", () => {
  for (const id of FILTER_IDS) $(id).value = "";
  state.project = "";
  renderProjects();
  reload();
});
$("project-search").addEventListener("input", renderProjects);

$("select-page").addEventListener("change", (event) => {
  setSelection({ ids: event.target.checked ? state.items.map(({ id }) => id) : [] });
  renderList();
});
$("select-matching").addEventListener("click", () => {
  setSelection({ allMatching: true });
  renderList();
});
$("remove").addEventListener("click", () => runBulk(state.trashed ? "purge" : "trash"));
$("restore").addEventListener("click", () => runBulk("restore"));
$("merge").addEventListener("click", runMerge);
$("merge-target").addEventListener("change", () => { $("merge-ok").disabled = !$("merge-target").value; });
$("merge-ok").addEventListener("click", () => $("merge-dialog").close("ok"));
$("merge-cancel").addEventListener("click", () => $("merge-dialog").close());
$("confirm-ok").addEventListener("click", () => $("confirm").close("ok"));
$("confirm-cancel").addEventListener("click", () => $("confirm").close());

function goToPage(page) {
  state.offset = Math.max(0, page - 1) * PAGE_SIZE;
  loadMemories().then(() => window.scrollTo(0, 0));
}
$("prev").addEventListener("click", () => goToPage(state.offset / PAGE_SIZE));
$("next").addEventListener("click", () => goToPage(state.offset / PAGE_SIZE + 2));

$("view-active").addEventListener("click", () => setView(false));
$("view-trash").addEventListener("click", () => setView(true));
$("logout").addEventListener("click", () => showLogin());
$("login-form").addEventListener("submit", (event) => {
  event.preventDefault();
  sessionStorage.setItem(TOKEN_KEY, $("token").value);
  $("token").value = "";
  start();
});

if (sessionStorage.getItem(TOKEN_KEY)) start();
else showLogin();
