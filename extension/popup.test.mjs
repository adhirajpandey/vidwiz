// Runs the real popup in a simulated DOM. jsdom comes from the web app's
// dependencies, so install them first, as CI does.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { after, before, it } from "node:test";

const { JSDOM } = createRequire(new URL("../frontend/package.json", import.meta.url))("jsdom");

const VIDEO = { videoId: "aaaaaaaaaaa", title: "A video", channel: "A channel", seconds: 30, ad: false };
const moment = (id, note) => ({ id, video_id: VIDEO.videoId, at_seconds: id * 10, note, ai_text: null, ai_status: "not_requested", quote: null });
const SHARE = { token: "Ab3-_xYz9Q0", kind: "moment", moment_id: 1, video_id: VIDEO.videoId, include_notes: true, view_count: 0, created_at: "2026-12-09T10:00:00Z", shared_at: null };
const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");

const requests = [];
// Responses by "METHOD /path"; a function is called per request, so a test can hold one.
const routes = {};
const intervals = [];
let dom;

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function until(check, ms = 2000) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check(), "timed out");
}
function held() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}
const respond = (status, body) => ({ ok: status < 300, status, json: async () => body });

const $ = (id) => dom.window.document.getElementById(id);
const row = (id) => $("moments").querySelector(`li[data-moment-id="${id}"]`);
function choose(id, label) {
  row(id).querySelector(".actions-toggle").click();
  const item = [...row(id).querySelectorAll('[role="menuitem"]')].find((button) => button.textContent === label);
  item.click();
}

before(async () => {
  const html = readFileSync(new URL("./popup.html", import.meta.url), "utf8").replace(/<script[^>]*><\/script>/, "");
  dom = new JSDOM(html, { pretendToBeVisual: true, url: "chrome-extension://test/popup.html" });
  const { window } = dom;
  window.matchMedia = () => ({ matches: false });
  window.HTMLElement.prototype.scrollIntoView = () => {};
  for (const key of ["window", "document", "innerHeight", "innerWidth", "MutationObserver", "matchMedia", "requestAnimationFrame", "location"]) {
    Object.defineProperty(globalThis, key, { value: window[key], configurable: true, writable: true });
  }
  // The popup's playhead check repeats; stop it when the tests end.
  const setIntervalNode = globalThis.setInterval;
  globalThis.setInterval = (...args) => { const id = setIntervalNode(...args); intervals.push(id); return id; };

  const storage = { token: `header.${payload}.signature` };
  globalThis.chrome = {
    storage: { local: { get: async (key) => ({ [key]: storage[key] }), set: async (values) => Object.assign(storage, values), remove: async (key) => { delete storage[key]; } } },
    commands: { getAll: async () => [{ name: "capture-moment", shortcut: "Alt+S" }] },
    tabs: {
      query: async () => [{ id: 1, url: `https://www.youtube.com/watch?v=${VIDEO.videoId}` }],
      sendMessage: async () => ({ ...VIDEO }),
      create: () => {},
    },
  };
  globalThis.fetch = async (url, init) => {
    const path = url.replace("https://api.vidwiz.online/v2", "");
    const key = `${init.method} ${path}`;
    requests.push({ key, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const route = routes[key];
    if (!route) return respond(404, { error: { code: "NOT_FOUND", message: `No route for ${key}` } });
    return typeof route === "function" ? route() : route;
  };
  globalThis.ClipboardItem = class { constructor(items) { this.items = items; } };
  globalThis.clipboardWrites = [];
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { write: async ([item]) => { const blob = await item.items["text/plain"]; clipboardWrites.push(await blob.text()); } } },
  });

  routes["GET /videos/aaaaaaaaaaa/moments"] = respond(200, [moment(1, "First"), moment(2, null)]);
  routes["GET /users/me"] = respond(200, { name: "Ada", email: "ada@example.com", credits_balance: 5, ai_moments_default: false, profile_image_url: null });
  await import("./popup.js");
  await until(() => row(1) && $("profile").getAttribute("aria-label"));
});

after(() => intervals.forEach((id) => clearInterval(id)));

it("keeps the row as it is while its link is copied", async () => {
  // A refresh is loading when the copy starts: a save starts one and it waits.
  const refresh = held();
  routes["POST /captures"] = respond(201, { moment: { id: 2 }, merged: false });
  routes["GET /videos/aaaaaaaaaaa/moments"] = () => refresh.promise;
  $("capture-form").requestSubmit();
  await until(() => requests.filter(({ key }) => key === "GET /videos/aaaaaaaaaaa/moments").length === 2);

  const share = held();
  routes["POST /shares"] = () => share.promise;
  routes[`PATCH /shares/${SHARE.token}`] = respond(200, { ...SHARE, shared_at: "2026-12-09T10:00:01Z" });
  const before = row(1);
  choose(1, "Copy share link");
  await until(() => requests.some(({ key }) => key === "POST /shares"));
  assert.deepEqual(requests.find(({ key }) => key === "POST /shares").body, { moment_id: 1 });
  assert.equal(dom.window.document.activeElement, before.querySelector(".actions-toggle"));

  // Delete, here and in another row, and Edit note wait for the copy.
  choose(1, "Delete");
  choose(2, "Delete");
  choose(2, "Add note");
  assert.equal($("moments").querySelector(".confirming, .editing, .delete-bar, .note-editor"), null);

  // The refresh that was loading comes back with a change; it isn't drawn.
  routes["GET /videos/aaaaaaaaaaa/moments"] = respond(200, [moment(1, "Changed"), moment(2, null)]);
  refresh.release(respond(200, [moment(1, "Changed"), moment(2, null)]));
  for (let i = 0; i < 20; i++) await settle();
  assert.equal(row(1), before, "the list was redrawn during the copy");
  assert.equal(row(1).querySelector(".note").textContent, "First");
  assert.ok(!requests.some(({ key }) => key.startsWith("DELETE")));

  share.release(respond(201, SHARE));
  await until(() => $("feedback").textContent.includes("Link copied"));
  assert.deepEqual(clipboardWrites, [`https://vidwiz.online/s/${SHARE.token}`]);
  await until(() => requests.some(({ key }) => key === `PATCH /shares/${SHARE.token}`));

  // Afterwards the row's actions work again, and the list is fetched again
  // on the next 3-second refresh.
  choose(1, "Delete");
  assert.ok(row(1).classList.contains("confirming"));
  row(1).querySelector(".delete-bar .ghost").click();
  await until(() => row(1).querySelector(".note")?.textContent === "Changed", 5000);
});

it("shows a failed copy in the row", async () => {
  routes["POST /shares"] = respond(409, { error: { code: "MOMENT_UNRESOLVED", message: "Moment is past the end of the video", details: null } });
  choose(2, "Copy share link");
  await until(() => row(2).querySelector(".share-error"));
  assert.equal(row(2).querySelector(".share-error").textContent, "This moment is past the end of the video.");
  assert.equal(dom.window.document.activeElement, row(2).querySelector(".actions-toggle"));
});
