import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { ApiError, createShare, markShared } from "./api.js";
import { SHARE_ERRORS, copyShareLink } from "./share.js";

// A session token that expires in an hour.
const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
const TOKEN = `header.${payload}.signature`;
const SHARE = { token: "Ab3-_xYz9Q0", kind: "moment", moment_id: 7, video_id: "aaaaaaaaaaa", include_notes: true, view_count: 0, created_at: "2026-12-09T10:00:00Z", shared_at: null };

let storage;
let requests;
let responses;

function respond(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

beforeEach(() => {
  storage = { token: TOKEN };
  requests = [];
  responses = [];
  globalThis.chrome = {
    storage: {
      local: {
        get: async (key) => ({ [key]: storage[key] }),
        set: async (values) => Object.assign(storage, values),
        remove: async (key) => { delete storage[key]; },
      },
    },
  };
  globalThis.fetch = async (url, init) => {
    requests.push({ url, method: init.method, headers: init.headers, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const next = responses.shift() ?? respond(200, {});
    if (next instanceof Error) throw next;
    return next;
  };
});

describe("createShare", () => {
  it("posts the moment ID with the session token and returns the share", async () => {
    responses.push(respond(201, SHARE));
    assert.deepEqual(await createShare(7), SHARE);
    assert.deepEqual(requests, [{
      url: "https://api.vidwiz.online/v2/shares",
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
      body: { moment_id: 7 },
    }]);
  });

  it("keeps the API's error code", async () => {
    responses.push(respond(409, { error: { code: "MOMENT_UNRESOLVED", message: "Moment is past the end of the video", details: null } }));
    await assert.rejects(createShare(7), (error) => error instanceof ApiError && error.status === 409 && error.code === "MOMENT_UNRESOLVED");
  });

  it("treats a 401 like every other call and clears the token", async () => {
    responses.push(respond(401, { error: { code: "UNAUTHORIZED", message: "Not signed in" } }));
    await assert.rejects(createShare(7), (error) => error.status === 401);
    assert.equal(storage.token, undefined);
  });
});

describe("markShared", () => {
  it("patches the share with shared: true", async () => {
    responses.push(respond(200, { ...SHARE, shared_at: "2026-12-09T10:00:01Z" }));
    await markShared(SHARE.token);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, `https://api.vidwiz.online/v2/shares/${SHARE.token}`);
    assert.equal(requests[0].method, "PATCH");
    assert.deepEqual(requests[0].body, { shared: true });
  });
});

// The clipboard reads the ClipboardItem's promise, like Chrome does.
class FakeClipboardItem {
  constructor(items) { this.items = items; }
}
globalThis.ClipboardItem = FakeClipboardItem;

function clipboard({ fails = null } = {}) {
  const board = { written: null };
  board.write = async ([item]) => {
    // The write starts before the request is sent, which keeps the click's activation.
    board.requestsAtWrite = requests.length;
    assert.ok(item instanceof FakeClipboardItem);
    const blob = await item.items["text/plain"];
    if (fails) throw fails;
    assert.equal(blob.type, "text/plain");
    board.written = await blob.text();
  };
  return board;
}

describe("copyShareLink", () => {
  it("writes the share URL, then marks the share as shared", async () => {
    responses.push(respond(201, SHARE), respond(200, { ...SHARE, shared_at: "2026-12-09T10:00:01Z" }));
    const board = clipboard();
    assert.deepEqual(await copyShareLink(7, board), SHARE);
    assert.equal(board.requestsAtWrite, 0);
    assert.equal(board.written, `https://vidwiz.online/s/${SHARE.token}`);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(requests.map(({ method, url, body }) => [method, url, body]), [
      ["POST", "https://api.vidwiz.online/v2/shares", { moment_id: 7 }],
      ["PATCH", `https://api.vidwiz.online/v2/shares/${SHARE.token}`, { shared: true }],
    ]);
  });

  it("doesn't mark the share when the clipboard write fails", async () => {
    responses.push(respond(200, SHARE));
    const board = clipboard({ fails: new DOMException("Document is not focused.", "NotAllowedError") });
    // The link exists, so the message says the copy failed, not the link.
    await assert.rejects(copyShareLink(7, board), { message: "The link could not be copied." });
    assert.equal(SHARE_ERRORS.notCopied, "The link could not be copied.");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(requests.map(({ method }) => method), ["POST"]);
  });

  it("ignores a failure to mark, since the link was copied", async () => {
    responses.push(respond(201, SHARE), respond(500, {}));
    const board = clipboard();
    assert.deepEqual(await copyShareLink(7, board), SHARE);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests.length, 2);
  });

  it("says when the moment is past the end of the video", async () => {
    responses.push(respond(409, { error: { code: "MOMENT_UNRESOLVED", message: "Moment is past the end of the video", details: null } }));
    const board = clipboard();
    await assert.rejects(copyShareLink(7, board), { message: SHARE_ERRORS.unresolved });
    assert.equal(SHARE_ERRORS.unresolved, "This moment is past the end of the video.");
    assert.equal(board.written, null);
    assert.equal(requests.length, 1);
  });

  it("says the link was not created for any other failure", async () => {
    responses.push(respond(404, { error: { code: "NOT_FOUND", message: "Moment not found" } }));
    await assert.rejects(copyShareLink(7, clipboard()), { message: "The link was not created." });
    responses.push(respond(409, { error: { code: "CONFLICT", message: "Conflict" } }));
    await assert.rejects(copyShareLink(7, clipboard()), { message: SHARE_ERRORS.failed });
    responses.push(new TypeError("Failed to fetch"));
    await assert.rejects(copyShareLink(7, clipboard()), { message: SHARE_ERRORS.failed });
  });

  it("passes a 401 through so the popup shows the login view", async () => {
    responses.push(respond(401, { error: { code: "UNAUTHORIZED", message: "Not signed in" } }));
    await assert.rejects(copyShareLink(7, clipboard()), (error) => error instanceof ApiError && error.status === 401);
    assert.equal(storage.token, undefined);
  });
});
