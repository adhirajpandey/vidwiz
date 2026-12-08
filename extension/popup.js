import { ApiError, MESSAGES, api, capture, formatClock, getToken, isVideoUrl, playFrom, webUrl } from "./api.js";
import { ARRIVAL_HOLD_MS, arrivalPhase } from "./arrival.js";
import { copyShareLink } from "./share.js";
import { tooltip } from "./tooltip.js";

const $ = (id) => document.getElementById(id);
const VIEWS = ["login-view", "idle-view", "reload-view", "capture-view"];
const show = (id) => {
  for (const view of VIEWS) $(view).classList.toggle("hidden", view !== id);
  // The video card opens VidWiz; other views keep the header link.
  $("profile").classList.add("hidden");
  $("open-app").classList.toggle("hidden", id === "capture-view");
};
const openTab = (path) => chrome.tabs.create({ url: webUrl(path) });
const onClick = (id, handler) => $(id).addEventListener("click", (event) => { event.preventDefault(); handler(); });

// A confirmation fades after a few seconds; errors stay until the next save.
const CONFIRMATION_MS = 3000;
let feedbackTimer = null;

function feedback(text, kind = "") {
  const element = $("feedback");
  clearTimeout(feedbackTimer);
  element.textContent = text;
  element.className = `feedback ${kind}`;
  if (text && kind === "success") {
    const icon = document.createElement("span");
    icon.className = "feedback-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "✓";
    element.prepend(icon);
    feedbackTimer = setTimeout(() => {
      element.classList.add("leaving");
      feedbackTimer = setTimeout(() => feedback(""), 250);
    }, CONFIRMATION_MS);
  }
}

/** The web app's coin mark for credits. */
function coin() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6"/><path d="M18.09 10.37A6 6 0 1 1 10.34 18"/><path d="M7 6h1v4"/><path d="m16.71 13.88.7.71-2.82 2.82"/></g>';
  return svg;
}

/** The web app's Loader2, spun by CSS while the AI line is being written. */
function spinner() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "spinner");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("aria-hidden", "true");
  svg.innerHTML = '<path d="M21 12a9 9 0 1 1-6.219-8.56" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>';
  return svg;
}

function showLogin(reason) {
  if (reason) $("login-reason").textContent = reason;
  show("login-view");
}

function showProfile(profile) {
  if ($("capture-view").classList.contains("hidden")) return;
  const name = profile.name || profile.email || "Account";
  const credits = profile.credits_balance === 1 ? "1 credit" : `${profile.credits_balance} credits`;
  $("profile").setAttribute("aria-label", `${name}, ${credits}. Open Settings`);
  tooltip($("profile"), [name, credits, "Open Settings"]);
  $("profile-initial").textContent = name.slice(0, 1).toUpperCase();
  const image = $("profile-image");
  image.onerror = () => image.classList.add("hidden");
  if (profile.profile_image_url && image.getAttribute("src") !== profile.profile_image_url) {
    image.classList.remove("hidden");
    image.src = profile.profile_image_url;
  } else if (!profile.profile_image_url) {
    image.classList.add("hidden");
    image.removeAttribute("src");
  }
  $("open-app").classList.add("hidden");
  $("profile").classList.remove("hidden");
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function currentVideo(tab) {
  try {
    return await chrome.tabs.sendMessage(tab.id, { action: "getVideo" });
  } catch {
    return null; // The page loaded before the extension; a reload fixes it.
  }
}

// The status line under a moment while its AI line is pending or didn't happen,
// in the web app's words.
const STATUS = {
  queued: { text: "Writing the AI line…", pending: true, spinner: true },
  waiting_transcript: { text: "AI line waits for the transcript", pending: true },
  no_transcript: { text: "This video has no transcript, so there is no AI line or quote" },
  insufficient_credits: { text: "Not enough credits for the AI line.", link: { text: "Get credits", path: "/settings#credits" }, warning: true },
  failed: { text: "The AI line failed.", link: { text: "Retry in VidWiz", path: null } },
};

const isPending = (moment) => Boolean(STATUS[moment.ai_status]?.pending);

/** The web app's AI line mark. */
function sparkle() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "AI-generated line");
  tooltip(svg, "AI-generated line");
  svg.innerHTML = '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>';
  return svg;
}

function momentRow(tab, moment) {
  const start = playFrom(moment);
  const item = document.createElement("li");
  item.dataset.momentId = String(moment.id);
  if (moment.id === highlightId) showArrival(item);
  item.classList.toggle("editing", moment.id === editingId);
  item.classList.toggle("confirming", moment.id === confirmingId);
  const time = document.createElement("button");
  time.className = "time tabular";
  time.dataset.focus = "time";
  time.textContent = formatClock(moment.at_seconds);
  time.setAttribute("aria-label", `Play from ${formatClock(start)}`);
  tooltip(time, `Play from ${formatClock(start)}`);
  time.addEventListener("click", () => chrome.tabs.sendMessage(tab.id, { action: "seek", seconds: start }).catch(() => {}));

  const body = document.createElement("div");
  body.className = "moment-body";
  const add = (className, text) => {
    const element = document.createElement("p");
    element.className = `moment-text ${className}`;
    element.textContent = text;
    body.append(element);
    return element;
  };
  // Like the web app: the AI line and note lead, and the quote shows only without them.
  if (moment.ai_text) {
    const line = add("ai", "");
    const text = document.createElement("span");
    text.textContent = moment.ai_text;
    line.append(sparkle(), text);
  }
  // While the note is being edited, the field takes its place.
  if (moment.note && editingId !== moment.id) add("note", moment.note);
  const status = moment.ai_text ? null : STATUS[moment.ai_status];
  if (status) {
    const line = document.createElement("p");
    line.className = `moment-status${status.warning ? " warning" : ""}`;
    line.textContent = status.text;
    if (status.warning) line.prepend(coin());
    if (status.spinner) line.prepend(spinner());
    if (status.link) {
      const link = document.createElement("a");
      link.href = "#";
      link.textContent = status.link.text;
      link.addEventListener("click", (event) => {
        event.preventDefault();
        openTab(status.link.path ?? `/v/${moment.video_id}`);
      });
      line.append(" ", link);
    }
    body.append(line);
  }
  if (!moment.ai_text && !moment.note) {
    if (moment.quote) add("quote", moment.quote);
    else if (!status) add("pending", "Saved moment");
  }
  if (editingId === moment.id) body.append(noteEditor(tab, moment));
  if (confirmingId === moment.id) body.append(deleteConfirm(tab, moment));
  if (shareError?.id === moment.id) body.append(shareErrorLine(false));
  item.append(time, body, momentActions(tab, moment));
  return item;
}

// A click outside a moment's "…" menu closes it, and so does scrolling the
// list, since the open menu is placed against the popup rather than its row.
document.addEventListener("click", (event) => {
  if (!event.target.closest?.(".actions")) closeActionsMenu?.();
});
document.addEventListener("scroll", () => closeActionsMenu?.(), true);

// One row at a time can edit its note or confirm a delete. While it does, the
// list doesn't redraw, so a refresh can't wipe what the user is typing.
let editingId = null;
let confirmingId = null;
let closeActionsMenu = null;
// True while a row's edit, delete, or copy request is out. The row stays as it
// is until the request ends, so nothing can start a second one or drop the draft.
let mutating = false;
// Copy share link: the row whose link is being copied, and the last failure,
// kept so list refreshes redraw it.
let copyingId = null;
let shareError = null;
const busy = () => editingId !== null || confirmingId !== null || copyingId !== null;

function setRowState(tab, { editing = null, confirming = null }) {
  if (mutating) return;
  const previous = editingId ?? confirmingId;
  const rows = [...$("moments").querySelectorAll("li[data-moment-id]")];
  const index = rows.findIndex((row) => row.dataset.momentId === String(previous));
  listChanged++;
  editingId = editing;
  confirmingId = confirming;
  paint(tab);
  const list = $("moments");
  const field = list.querySelector(".editing textarea, .confirming .confirm-delete");
  if (field) return field.focus();
  if (previous === null) return;
  // Back to the row's "…" button, or the row that took a deleted row's place.
  const remaining = [...list.querySelectorAll("li[data-moment-id]")];
  const target = remaining.find((row) => row.dataset.momentId === String(previous)) ?? remaining[Math.min(index, remaining.length - 1)];
  target?.querySelector(".actions-toggle")?.focus();
}

/** The "…" menu on a moment, like the web app's: add or edit the note, or delete. */
function momentActions(tab, moment) {
  const wrap = document.createElement("div");
  wrap.className = "actions";
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "actions-toggle";
  toggle.dataset.focus = "actions";
  toggle.setAttribute("aria-label", "Moment actions");
  tooltip(toggle, "Moment actions");
  toggle.setAttribute("aria-haspopup", "menu");
  toggle.setAttribute("aria-expanded", "false");
  toggle.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><g fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></g></svg>';
  const menu = document.createElement("div");
  menu.className = "actions-menu hidden";
  menu.setAttribute("role", "menu");
  const item = (label, className, onSelect) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `option ${className}`;
    button.setAttribute("role", "menuitem");
    button.textContent = label;
    button.addEventListener("click", () => { close(); onSelect(); });
    menu.append(button);
    return button;
  };
  // Share comes first, as in the web app; Delete stays last.
  item("Copy share link", "", () => void copyLink(moment, toggle));
  item(moment.note ? "Edit note" : "Add note", "", () => setRowState(tab, { editing: moment.id }));
  item("Delete", "destructive", () => setRowState(tab, { confirming: moment.id }));

  function close() {
    menu.classList.add("hidden");
    toggle.setAttribute("aria-expanded", "false");
    if (closeActionsMenu === close) closeActionsMenu = null;
  }
  toggle.addEventListener("click", (event) => {
    event.stopPropagation();
    if (!menu.classList.contains("hidden")) return close();
    closeActionsMenu?.();
    menu.classList.remove("hidden");
    placeMenu(toggle, menu);
    toggle.setAttribute("aria-expanded", "true");
    closeActionsMenu = close;
    menu.querySelector("button").focus();
  });
  menu.addEventListener("keydown", (event) => {
    const items = [...menu.querySelectorAll("button")];
    const index = items.indexOf(document.activeElement);
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      toggle.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      items[event.key === "Home" ? 0 : items.length - 1].focus();
    } else if (event.key === "Tab") {
      event.preventDefault();
      close();
      toggle.focus();
    }
  });
  // Leaving the menu with focus closes it, like the web app's menus.
  wrap.addEventListener("focusout", (event) => {
    if (!menu.classList.contains("hidden") && !wrap.contains(event.relatedTarget)) close();
  });
  wrap.append(toggle, menu);
  return wrap;
}

// Below the "…" button, or above it near the popup's bottom, kept inside the popup.
function placeMenu(toggle, menu) {
  const gap = 4;
  const edge = 6;
  const rect = toggle.getBoundingClientRect();
  const { width, height } = menu.getBoundingClientRect();
  let top = rect.bottom + gap;
  if (top + height > innerHeight - edge) top = rect.top - gap - height;
  top = Math.max(edge, Math.min(top, innerHeight - edge - height));
  const left = Math.max(edge, Math.min(rect.right - width, innerWidth - edge - width));
  menu.style.top = `${Math.round(top)}px`;
  menu.style.left = `${Math.round(left)}px`;
}

function rowError(container, error) {
  if (error instanceof ApiError && error.status === 401) {
    showLogin(error.message);
    return;
  }
  let line = container.querySelector(".row-error");
  if (!line) {
    line = document.createElement("p");
    line.className = "row-error";
    line.setAttribute("role", "alert");
    container.append(line);
  }
  line.textContent = error.message;
}

function shareErrorLine(announce) {
  const line = document.createElement("p");
  line.className = "row-error share-error";
  // Announced once, not again on every list refresh.
  if (announce) line.setAttribute("role", "alert");
  line.textContent = shareError.message;
  return line;
}

/**
 * Copies the moment's share link. It runs inside the menu item's click, so
 * the clipboard write keeps the click's user activation. Focus returns to the
 * row's "…" button, as when the menu closes with Esc. Errors show in the row.
 */
async function copyLink(moment, toggle) {
  if (mutating) return toggle.focus();
  const copying = copyShareLink(moment.id);
  toggle.focus();
  // Like an edit or delete: other rows' actions wait, and a refresh already
  // loading is discarded and fetched again afterwards.
  mutating = true;
  copyingId = moment.id;
  listChanged++;
  shareError = null;
  for (const line of $("moments").querySelectorAll(".share-error")) line.remove();
  try {
    await copying;
    feedback("Link copied", "success");
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      showLogin(error.message);
      return;
    }
    shareError = { id: moment.id, message: error.message };
    // Added to the row as it is; a redraw would drop another row's note draft.
    $("moments").querySelector(`li[data-moment-id="${moment.id}"] .moment-body`)?.append(shareErrorLine(true));
  } finally {
    mutating = false;
    copyingId = null;
  }
}

/** Edits the note in place: Enter saves, Shift+Enter adds a line, Esc cancels. Empty removes it. */
function noteEditor(tab, moment) {
  const form = document.createElement("form");
  form.className = "note-editor";
  const field = document.createElement("textarea");
  field.rows = 1;
  field.value = moment.note ?? "";
  field.placeholder = "Note";
  field.setAttribute("aria-label", "Note");
  const buttons = document.createElement("div");
  buttons.className = "row-buttons";
  const save = document.createElement("button");
  save.type = "submit";
  save.className = "primary small";
  save.textContent = "Save";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "ghost small";
  cancel.textContent = "Cancel";
  buttons.append(save, cancel);
  form.append(field, buttons);

  const done = () => setRowState(tab, {});
  cancel.addEventListener("click", done);
  field.addEventListener("input", () => fit(field));
  field.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      done();
    } else if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    // Enter submits even with Save disabled, so check for a request already out.
    if (mutating) return;
    mutating = true;
    save.disabled = cancel.disabled = field.readOnly = true;
    try {
      const updated = await api(`/moments/${moment.id}`, { method: "PATCH", body: { note: field.value.trim() || null } });
      lastMoments = lastMoments.map((item) => (item.id === moment.id ? updated : item));
      mutating = false;
      done();
    } catch (error) {
      mutating = false;
      save.disabled = cancel.disabled = field.readOnly = false;
      rowError(form, error);
    }
  });
  requestAnimationFrame(() => {
    fit(field);
    field.setSelectionRange(field.value.length, field.value.length);
  });
  return form;
}

/** Asks before deleting, inside the row; there is no undo. */
function deleteConfirm(tab, moment) {
  const bar = document.createElement("div");
  bar.className = "delete-bar";
  const label = document.createElement("span");
  label.textContent = "Delete this moment?";
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "danger small confirm-delete";
  remove.textContent = "Delete";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "ghost small";
  cancel.textContent = "Cancel";
  bar.append(label, remove, cancel);
  const done = () => setRowState(tab, {});
  cancel.addEventListener("click", done);
  bar.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      done();
    }
  });
  remove.addEventListener("click", async () => {
    if (mutating) return;
    mutating = true;
    remove.disabled = cancel.disabled = true;
    try {
      await api(`/moments/${moment.id}`, { method: "DELETE" });
      lastMoments = lastMoments.filter((item) => item.id !== moment.id);
      if (highlightId === moment.id) clearArrival();
      mutating = false;
      done();
    } catch (error) {
      mutating = false;
      remove.disabled = cancel.disabled = false;
      rowError(bar, error);
    }
  });
  return bar;
}

// While an AI line is on its way, refresh the list like the web app does.
const POLL_MS = 3000;
const POLL_LIMIT_MS = 3 * 60 * 1000;
let pollTimer = null;
let pollUntil = 0;
// The moment just saved or merged into: scrolled to and tinted when it first
// appears, then faded away, like the web app's arrivals. Its clock starts when
// it is first shown, so the list's polling redraws continue it.
let highlightId = null;
let highlightShownAt = null;
let highlightTimer = null;
let scrollToHighlight = false;

function arriveAt(id) {
  clearTimeout(highlightTimer);
  highlightId = id;
  highlightShownAt = null;
  scrollToHighlight = true;
}

function clearArrival() {
  clearTimeout(highlightTimer);
  highlightId = null;
  highlightShownAt = null;
}

/** Sets the row's tint for now and returns how long until it changes. */
function showArrival(item) {
  const elapsed = highlightShownAt === null ? 0 : Date.now() - highlightShownAt;
  const { phase, changesIn } = highlightShownAt === null
    ? { phase: "on", changesIn: null }
    : arrivalPhase(elapsed, matchMedia("(prefers-reduced-motion: reduce)").matches);
  // The row keeps its arrival spacing after the fade, so nothing moves.
  item.classList.add("arrival");
  item.classList.toggle("tinted", phase === "on");
  item.classList.toggle("fading", phase === "fading");
  // A redraw mid-fade continues the fade where it was.
  item.style.animationDelay = phase === "fading" ? `${ARRIVAL_HOLD_MS - elapsed}ms` : "";
  return changesIn;
}

function updateArrival() {
  clearTimeout(highlightTimer);
  const item = highlightId === null ? null : $("moments").querySelector(`li[data-moment-id="${highlightId}"]`);
  if (!item) return;
  highlightShownAt ??= Date.now();
  const changesIn = showArrival(item);
  if (changesIn !== null) highlightTimer = setTimeout(updateArrival, changesIn);
}

let lastMoments = [];
// A list response is stale if a newer request was sent, or a row was opened,
// edited, or deleted while it was out.
let listRequest = 0;
let listChanged = 0;

async function renderMoments(tab, videoId) {
  clearTimeout(pollTimer);
  if (busy()) {
    // Check again after the edit or delete finishes.
    if (Date.now() < pollUntil) pollTimer = setTimeout(() => void renderMoments(tab, videoId), POLL_MS);
    return;
  }
  const list = $("moments");
  const request = ++listRequest;
  const changed = listChanged;
  let moments;
  try {
    moments = await api(`/videos/${videoId}/moments`);
  } catch (error) {
    if (request !== listRequest) return;
    if (error instanceof ApiError && error.status === 401) {
      showLogin(error.message);
      return;
    }
    // Keep what's shown and try again while polling; say so only if nothing loaded yet.
    if (!list.querySelector("li:not(.muted)")) {
      const failed = document.createElement("li");
      failed.className = "muted";
      failed.textContent = "Couldn't load this video's moments. ";
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "link";
      retry.textContent = "Try again";
      retry.addEventListener("click", () => {
        pollUntil = Math.max(pollUntil, Date.now() + POLL_MS);
        void renderMoments(tab, videoId);
      });
      failed.append(retry);
      // A failed Try again replaces its own button; keep focus on the new one.
      const retrying = list.contains(document.activeElement);
      list.replaceChildren(failed);
      if (retrying) retry.focus();
    }
    if (Date.now() < pollUntil) pollTimer = setTimeout(() => void renderMoments(tab, videoId), POLL_MS);
    return;
  }
  if (request !== listRequest) return;
  if (busy() || changed !== listChanged) {
    // Fetch again once the row is done, so the response can't undo its change.
    return void renderMoments(tab, videoId);
  }
  lastMoments = moments;
  paint(tab);
  if (moments.some(isPending) && Date.now() < pollUntil) {
    pollTimer = setTimeout(() => void renderMoments(tab, videoId), POLL_MS);
  }
}

/** Draws the list from the last loaded moments. */
function paint(tab) {
  closeActionsMenu = null;
  const list = $("moments");
  const moments = lastMoments;
  // Polling redraws every row; keep keyboard focus on the same control.
  const active = list.contains(document.activeElement) ? document.activeElement : null;
  const focusRow = active?.closest("li")?.dataset.momentId;
  // An open menu doesn't survive the redraw, so focus goes back to its "…" button.
  const focusKey = active?.closest(".actions") ? "actions" : active?.dataset.focus;
  list.replaceChildren(...moments.map((moment) => momentRow(tab, moment)));
  if (focusRow && focusKey) list.querySelector(`li[data-moment-id="${focusRow}"] [data-focus="${focusKey}"]`)?.focus();
  // A successful Try again replaces its own button; move to the first moment.
  else if (active) list.querySelector("[data-focus]")?.focus();
  list.classList.toggle("busy", busy());
  $("moment-count").textContent = moments.length === 1 ? "1 moment" : `${moments.length} moments`;
  updateArrival();
  if (scrollToHighlight && list.querySelector(".arrival")) {
    scrollToHighlight = false;
    list.querySelector(".arrival").scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
  if (!moments.length) {
    const empty = document.createElement("li");
    empty.className = "muted";
    empty.textContent = "No moments yet.";
    list.append(empty);
  }
}

function refreshMoments(tab, videoId) {
  pollUntil = Date.now() + POLL_LIMIT_MS;
  void renderMoments(tab, videoId);
}

/** One line like the web app's note field, growing to five lines as the note gets longer. */
function fit(field) {
  field.style.height = "auto";
  field.style.height = `${Math.min(field.scrollHeight + 2, 128)}px`;
  field.style.overflowY = field.scrollHeight + 2 > 128 ? "auto" : "hidden";
}
const fitNote = () => fit($("note"));

async function shortcutLabel() {
  const commands = await chrome.commands.getAll();
  return commands.find((command) => command.name === "capture-moment")?.shortcut ?? "";
}

/** The save options menu beside Save moment, as in the web app. */
/**
 * Shows the credit balance where it matters: in the menu's AI line cost, and
 * as a notice above Save moment when the default would need a credit and none
 * are left. Saving still works; the moment is kept without an AI line.
 */
let creditBalance = null;
function showCredits(balance, aiDefault) {
  creditBalance = balance;
  const option = $("capture-menu").querySelector('.option[data-ai="true"]');
  const cost = option.querySelector(".cost");
  const empty = balance <= 0;
  cost.textContent = empty ? "No credits" : `1 credit · ${balance} left`;
  option.classList.toggle("empty", empty);
  $("credits-notice").classList.toggle("hidden", !(empty && aiDefault));
}

// The save options show the user's default and balance, so the arrow stays
// disabled until the profile loads.
let menuReady = false;
function setupMenu(aiDefault, save) {
  const toggle = $("capture-toggle");
  const menu = $("capture-menu");
  const options = [...menu.querySelectorAll(".option")];
  for (const option of options) {
    const isDefault = (option.dataset.ai === "true") === aiDefault;
    option.setAttribute("aria-checked", String(isDefault));
    // These save right away; the default only changes in Settings.
    tooltip(option, () => {
      if (option.dataset.ai === "false") return "Save this moment without an AI line";
      return creditBalance !== null && creditBalance <= 0 ? "Save this moment. No credits left, so it won't get an AI line" : "Save this moment with an AI line";
    });
    option.addEventListener("click", () => {
      close();
      void save(option.dataset.ai === "true");
    });
  }

  // Chrome sizes the popup to its content, which leaves out the open menu, so
  // the popup grows to keep the usual 10px below it.
  function open() {
    menu.classList.remove("hidden");
    toggle.setAttribute("aria-expanded", "true");
    document.body.style.minHeight = `${Math.ceil(menu.getBoundingClientRect().bottom + 10)}px`;
    options[0].focus();
  }
  function close() {
    menu.classList.add("hidden");
    toggle.setAttribute("aria-expanded", "false");
    document.body.style.minHeight = "";
  }
  toggle.addEventListener("click", () => (menu.classList.contains("hidden") ? open() : close()));
  menu.addEventListener("keydown", (event) => {
    const items = [...options, $("change-default")];
    const index = items.indexOf(document.activeElement);
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      toggle.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      items[(index + step + items.length) % items.length].focus();
    }
  });
  document.addEventListener("click", (event) => {
    if (!menu.contains(event.target) && !toggle.contains(event.target)) close();
  });
  onClick("change-default", () => openTab("/settings#account"));
  menuReady = true;
}

async function init() {
  onClick("open-app", () => openTab("/"));
  $("profile").href = webUrl("/settings");
  onClick("profile", () => openTab("/settings"));
  onClick("brand", () => openTab("/"));
  $("login").addEventListener("click", () => openTab("/login"));
  const shortcut = await shortcutLabel();
  $("shortcut").textContent = shortcut;
  if (!shortcut) $("shortcut-help").textContent = "Use this popup to save the moment. Assign Capture the current moment at chrome://extensions/shortcuts to use a keyboard shortcut.";

  if (!(await getToken())) {
    showLogin();
    return;
  }
  const tab = await activeTab();
  if (!tab?.id || !isVideoUrl(tab.url)) {
    show("idle-view");
    return;
  }
  const video = await currentVideo(tab);
  if (!video) {
    $("reload").addEventListener("click", () => {
      chrome.tabs.reload(tab.id);
      window.close();
    });
    show("reload-view");
    return;
  }

  const buttons = () => [$("capture"), $("capture-toggle"), ...document.querySelectorAll("#capture-menu .option")];
  // The icon adds a note, then edits the open draft.
  function noteOpen(open) {
    $("capture-note").classList.toggle("hidden", !open);
    $("add-note").setAttribute("aria-expanded", String(open));
    $("add-note").setAttribute("aria-label", open ? "Edit note" : "Add note");
  }
  tooltip($("add-note"), () => $("add-note").getAttribute("aria-label"));
  function resetNote() {
    $("note").value = "";
    $("note").style.height = "";
    $("note").style.overflowY = "";
    noteOpen(false);
  }
  $("add-note").addEventListener("click", () => {
    noteOpen(true);
    fitNote();
    $("note").focus();
  });
  $("cancel-note").addEventListener("click", () => {
    resetNote();
    $("add-note").focus();
  });

  let saving = false;
  let ad = video.ad;
  const setDisabled = () => {
    for (const button of buttons()) button.disabled = saving || ad;
    if (!menuReady) $("capture-toggle").disabled = true;
    // Only waiting on the profile: keep the colour, so the button doesn't flash dark.
    $("capture-toggle").classList.toggle("loading", !menuReady && !saving && !ad);
    // Lock the draft during a request so success cannot erase newer edits.
    for (const id of ["note", "add-note", "cancel-note"]) $(id).disabled = saving;
  };

  /** `ai` undefined lets the server apply the user's default. */
  async function save(ai) {
    if (saving || ad) return;
    saving = true;
    let focusSave = false;
    const startedInForm = $("capture-form").contains(document.activeElement);
    setDisabled();
    // Save where the video is now, not where it was when the popup opened.
    const latest = await currentVideo(tab);
    // The tab left this video while the popup was open: show what it has now
    // instead of saving to a video that is no longer there.
    if (latest?.videoId !== video.videoId) {
      location.reload();
      return;
    }
    try {
      if (latest.ad) {
        feedback(MESSAGES.ad, "error");
        return;
      }
      const result = await capture({ ...latest, note: $("note").value.trim(), ai });
      saves += 1;
      // Disabled controls lose focus; restore it unless the user moved elsewhere.
      focusSave = startedInForm && (document.activeElement === document.body || $("capture-form").contains(document.activeElement));
      resetNote();
      const at = formatClock(latest.seconds);
      // The web app's wording.
      feedback(result.merged ? `Added to your moment near ${at}` : `Moment saved at ${at}`, "success");
      arriveAt(result.moment?.id ?? null);
      refreshMoments(tab, video.videoId);
      void refreshCredits();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        showLogin(error.message);
      } else {
        feedback(error.message, "error");
      }
    } finally {
      saving = false;
      setDisabled();
      if (focusSave) $("capture").focus();
    }
  }

  // Keep the button's time and the ad state in step with the playing video.
  function showPlayhead(current) {
    $("capture-time").textContent = `at ${formatClock(current.seconds)}`;
    if (current.ad !== ad) {
      ad = current.ad;
      setDisabled();
      feedback(ad ? MESSAGES.ad : "");
    }
  }

  // Wire saving before the controls show, so a save made before the profile
  // loads uses the server's default instead of submitting the page.
  let saves = 0;
  $("capture-form").addEventListener("submit", (event) => {
    event.preventDefault();
    void save(undefined);
  });
  $("note").addEventListener("input", fitNote);
  $("note").addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      $("capture-form").requestSubmit();
    } else if (event.key === "Escape") {
      // Like Cancel note; Escape would otherwise close the popup.
      event.preventDefault();
      $("cancel-note").click();
    }
  });

  show("capture-view");
  // The full title and channel when the card cuts them short.
  tooltip($("video-card"), () => {
    const title = $("video-title"), channel = $("video-channel");
    return [
      title.scrollHeight > title.clientHeight + 1 && video.title,
      channel.scrollWidth > channel.clientWidth && video.channel,
      "Open video in VidWiz",
    ];
  });
  $("video-title").textContent = video.title;
  $("video-channel").textContent = video.channel || "";
  $("video-channel").classList.toggle("hidden", !video.channel);
  const thumbnail = $("video-thumbnail");
  thumbnail.onerror = () => thumbnail.classList.add("hidden");
  thumbnail.src = `https://i.ytimg.com/vi/${video.videoId}/mqdefault.jpg`;
  $("video-card").href = webUrl(`/v/${video.videoId}`);
  $("capture-time").textContent = `at ${formatClock(video.seconds)}`;
  if (ad) feedback(MESSAGES.ad);
  setDisabled();
  setInterval(async () => {
    const current = await currentVideo(tab);
    // Autoplay or navigation changed the video, or the tab left it; reopen the
    // popup's view for what the tab shows now.
    if (current?.videoId !== video.videoId) location.reload();
    else showPlayhead(current);
  }, 500);
  onClick("video-card", () => openTab(`/v/${video.videoId}`));

  let aiDefault = null;
  // What Save moment will do now; unknown until the profile loads.
  tooltip($("capture"), () => {
    if (saving) return "Saving this moment…";
    if (ad) return "Saving is paused while an ad plays";
    if (aiDefault === null) return "Saves with your AI line default";
    if (!aiDefault) return "Saves without an AI line, your default. Free";
    if (creditBalance !== null && creditBalance <= 0) return "Saves without an AI line: no credits left";
    return "Saves with an AI line, your default. 1 credit";
  });
  // A save with an AI line spends a credit, so the balance is re-read after each save.
  async function refreshCredits() {
    if (aiDefault === null) return;
    try {
      const profile = await api("/users/me");
      showCredits(profile.credits_balance, aiDefault);
      showProfile(profile);
    } catch {
      // Keep the last balance shown.
    }
  }
  onClick("get-credits", () => openTab("/settings#credits"));
  $("credits-notice").querySelector(".coin").replaceWith(coin());
  // The moments don't need the profile, so both load at once.
  refreshMoments(tab, video.videoId);

  try {
    const savesBefore = saves;
    const profile = await api("/users/me");
    showProfile(profile);
    aiDefault = Boolean(profile.ai_moments_default);
    setupMenu(aiDefault, save);
    showCredits(profile.credits_balance, aiDefault);
    setDisabled();
    // A save during the request may have spent a credit after it was read.
    if (saves !== savesBefore) void refreshCredits();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      showLogin(error.message);
      return;
    }
    // Without the profile, Save moment still works with the server's default.
  }
}

void init();
