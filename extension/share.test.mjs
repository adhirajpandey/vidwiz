import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { ApiError, createShare, markShared } from "./api.js";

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
