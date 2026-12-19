import test from "node:test";
import assert from "node:assert/strict";
import { StagedUpload, CHUNK_BYTES, paidUploadCourse, PRIVATE_UPLOADS_ENABLED } from "../app/static/studio-upload.mjs";
import { StudioAPI } from "../app/static/studio-api.mjs";
const courseID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", uploadID = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const metadata = { slug: "cowboy-kilkenny", priceTier: "usd-4.99", courseVideo: { id: "keep" }, videos: [{ id: "keep-too" }] };
function setup({ lostPrepare = false, lostExecute = false, uncertain = false, temporary503Failures = 0, temporary429Failures = 0, retryAfterMilliseconds = 2000, lostReserve = false } = {}) {
  const stored = new Map(), storage = { getItem: k => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v), removeItem: k => stored.delete(k), get length() { return stored.size; }, key: i => [...stored.keys()][i] ?? null };
  const inputs = { video: new Blob([new Uint8Array(CHUNK_BYTES + 3).fill(7)], { type: "video/mp4" }), thumbnail: new Blob([new Uint8Array(3).fill(8)], { type: "image/png" }), title: "Private lesson" };
  const remote = { uploadID, draftRevision: 207, title: inputs.title, revision: 0, blocked: false, operation: null, files: Object.fromEntries(["video", "thumbnail"].map(k => [k, { byteLength: inputs[k].size, offset: 0, stored: false, created: false, parts: [] }])) };
  const effects = [], prepares = [], requests = [], executionBodies = [];
  const api = {
    async request(path, opts = {}) {
      requests.push([path, opts.method || "GET"]);
      if (opts.method === "POST" && !path.endsWith("operations")) { if (lostReserve) throw Error("lost reserve"); return { uploadID, maxChunkBytes: CHUNK_BYTES }; }
      if (opts.method === "POST") {
        assert.equal(remote.operation, null); assert.equal(opts.body.revision, remote.revision);
        const intent = opts.body.intent; prepares.push(intent);
        const token = { id: `00000000-0000-0000-0000-${String(++remote.revision).padStart(12, "0")}`, uploadID, fence: remote.revision, deadlineAt: Date.now() + 120000 };
        remote.operation = { token, intent };
        if (lostPrepare) { lostPrepare = false; throw Error("lost prepare"); }
        return { operation: token };
      }
      return structuredClone(remote);
    },
    async executeStagedOperation(path, fence, body, range) {
      const op = remote.operation; assert.ok(op); assert.equal(fence, op.token.fence); assert.ok(path.endsWith(op.token.id));
      executionBodies.push(body);
      if (temporary503Failures > 0) {
        temporary503Failures--;
        throw Object.assign(Error("temporary provider outage"), { status: 503 });
      }
      if (temporary429Failures > 0) {
        temporary429Failures--;
        throw Object.assign(Error("temporary ingress capacity"), { status: 429, ...(retryAfterMilliseconds === null ? {} : { retryAfterMilliseconds }) });
      }
      effects.push(op.token.id);
      if (uncertain) { remote.operation = null; remote.blocked = true; throw Error("uncertain effect"); }
      const { intent } = op, file = remote.files[intent.kind];
      if (intent.action === "create_multipart") { assert.equal(body, undefined); file.created = true; }
      else if (intent.action === "upload_part") {
        assert.equal(range, `bytes ${intent.offset}-${intent.offset + intent.byteLength - 1}/${file.byteLength}`);
        assert.equal(body.size, intent.byteLength);
        const { partNumber, offset, byteLength, sha256 } = intent;
        file.parts.push({ partNumber, offset, byteLength, sha256 }); file.offset += byteLength;
      } else file.stored = true;
      remote.operation = null;
      if (lostExecute) { lostExecute = false; throw Error("lost execute"); }
      return { state: "receipt_recorded" };
    },
  };
  const make = (changes = {}) => new StagedUpload({ api, storage, courseID, actorID: "author", revision: 207, metadata, ...changes });
  return { storage, stored, inputs, remote, effects, prepares, requests, executionBodies, make, api };
}
test("stages sequential bounded chunks with exact ranges without touching legacy links", async () => {
  const s = setup(), before = structuredClone(metadata), result = await s.make().run(s.inputs);
  assert.equal(result.state, "staged"); assert.deepEqual(metadata, before);
  assert.equal(s.effects.length, 7); assert.equal(new Set(s.effects).size, 7);
  assert.deepEqual(s.prepares.filter(p => p.action === "upload_part").map(p => p.byteLength), [CHUNK_BYTES, 3, 3]);
  assert.equal(result.progress.video.offset, s.inputs.video.size);
  assert.doesNotMatch([...s.stored.values()].join(""), /csrf|cookie|token|base64|blob:|ready|published|private-staged/i);
});
test("lost prepare ack reopens the exact operation without preparing a replacement", async () => {
  const s = setup({ lostPrepare: true }); await assert.rejects(s.make().run(s.inputs), /lost prepare/);
  assert.equal(s.prepares.length, 1); assert.equal(s.effects.length, 0);
  const id = s.remote.operation.token.id;
  assert.equal((await s.make().run(s.inputs)).state, "staged");
  assert.equal(s.effects[0], id); assert.equal(s.prepares.length, 7);
});
test("lost execution ack uses successful readback; no second effect", async () => {
  const s = setup({ lostExecute: true }); await assert.rejects(s.make().run(s.inputs), /lost execute/);
  await s.make().run(s.inputs); assert.equal(s.effects.length, 7); assert.equal(new Set(s.effects).size, 7);
});
test("two consecutive 503s reconcile the exact prepared permit before continuing with the retained File", async () => {
  const s = setup({ temporary503Failures: 2 });
  assert.equal((await s.make().run(s.inputs)).state, "staged");
  assert.equal(s.effects.length, 7); // The two 503 requests were not issued effects.
  assert.equal(s.prepares.length, 7); // No replacement prepared permit.
  assert.equal(s.executionBodies[0], s.executionBodies[1]);
  assert.equal(s.executionBodies[1], s.executionBodies[2]);
});
test("a locally staged chapter record still rejects reselected same-size or different-size bytes", async () => {
  const s = setup();
  await s.make().run(s.inputs);
  const sameSize = new Blob([new Uint8Array(s.inputs.video.size).fill(3)], { type: "video/mp4" });
  const differentSize = new Blob([new Uint8Array(s.inputs.video.size - 1).fill(7)], { type: "video/mp4" });
  await assert.rejects(s.make().run({ ...s.inputs, video: sameSize }), /exact same video/);
  await assert.rejects(s.make().run({ ...s.inputs, video: differentSize }), /exact same video/);
  assert.equal(s.effects.length, 7);
});
test("429 backs off, rereads the identical unissued permit, then continues once", async () => {
  const s = setup({ temporary429Failures: 1 }), waits = [];
  assert.equal((await s.make({ wait: async milliseconds => waits.push(milliseconds) }).run(s.inputs)).state, "staged");
  assert.deepEqual(waits, [2000]);
  assert.equal(s.effects.length, 7);
  assert.equal(s.prepares.length, 7);
  assert.equal(s.executionBodies[0], s.executionBodies[1]);
});
test("429 honors a 60-second Retry-After while the prepared permit remains valid", async () => {
  const s = setup({ temporary429Failures: 1, retryAfterMilliseconds: 60000 }), waits = [];
  assert.equal((await s.make({ wait: async milliseconds => waits.push(milliseconds) }).run(s.inputs)).state, "staged");
  assert.deepEqual(waits, [60000]); assert.equal(s.effects.length, 7); assert.equal(s.prepares.length, 7);
});
test("429 longer than 60 seconds pauses instead of shortening the server delay", async () => {
  const s = setup({ temporary429Failures: 1, retryAfterMilliseconds: 61000 });
  await assert.rejects(s.make({ wait: async () => { throw Error("must not wait"); } }).run(s.inputs), /service is busy/);
  assert.equal(s.effects.length, 0); assert.equal(s.prepares.length, 1); assert.equal(s.executionBodies.length, 1);
});
test("429 without Retry-After uses bounded 10s then 30s backoff", async () => {
  const s = setup({ temporary429Failures: 2, retryAfterMilliseconds: null }), waits = [];
  assert.equal((await s.make({ wait: async milliseconds => waits.push(milliseconds) }).run(s.inputs)).state, "staged");
  assert.deepEqual(waits, [10000, 30000]); assert.equal(s.effects.length, 7); assert.equal(s.prepares.length, 7);
});
test("pause during 429 backoff performs no further write", async () => {
  const s = setup({ temporary429Failures: 1 }); let uploader;
  uploader = s.make({ wait: async () => uploader.pause() });
  assert.equal((await uploader.run(s.inputs)).state, "paused");
  assert.equal(s.effects.length, 0); assert.equal(s.prepares.length, 1); assert.equal(s.executionBodies.length, 1);
});
test("429 does not replay when the prepared permit expires during backoff", async () => {
  const s = setup({ temporary429Failures: 1 }), original = s.api.executeStagedOperation;
  s.api.executeStagedOperation = async (...args) => {
    try { return await original(...args); }
    catch (error) { if (error.status === 429) s.remote.operation.token.deadlineAt = Date.now(); throw error; }
  };
  await assert.rejects(s.make({ wait: async () => { throw Error("must not wait"); } }).run(s.inputs), /prepared operation changed/);
  assert.equal(s.effects.length, 0); assert.equal(s.prepares.length, 1); assert.equal(s.executionBodies.length, 1);
});
test("third consecutive 503 exhausts automatic recovery and leaves the same permit paused", async () => {
  const s = setup({ temporary503Failures: 3 });
  await assert.rejects(s.make().run(s.inputs), /temporary provider outage/);
  assert.equal(s.effects.length, 0);
  assert.equal(s.prepares.length, 1);
  assert.equal(s.executionBodies.length, 3);
  assert.equal(JSON.parse([...s.stored.values()][0]).state, "paused");
});
test("uncertain/issued recovery never repeats or replaces an operation", async () => {
  const s = setup({ uncertain: true }); await assert.rejects(s.make().run(s.inputs), /uncertain/);
  await assert.rejects(s.make().run(s.inputs), /uncertain or expired/);
  assert.equal(s.effects.length, 1); assert.equal(s.prepares.length, 1);
});
test("lost reservation acknowledgement cannot create a duplicate reservation on retry", async () => {
  const s = setup({ lostReserve: true }); await assert.rejects(s.make().run(s.inputs), /lost reserve/);
  await assert.rejects(s.make().run(s.inputs), /reservation response was lost/);
  assert.equal(s.requests.length, 1);
});
test("explicit reservation capacity denial permits a later user retry without uncertain replacement", async () => {
  const s = setup(), original = s.api.request;
  s.api.request = async () => { throw Object.assign(Error("capacity"), { status: 429 }); };
  await assert.rejects(s.make().run(s.inputs), /capacity/); assert.equal(s.stored.size, 0);
  s.api.request = original; assert.equal((await s.make().run(s.inputs)).state, "staged");
});
test("same-size substituted files, stale revision and server part mismatch stop before mutation", async () => {
  const s = setup({ lostExecute: true }); await assert.rejects(s.make().run(s.inputs));
  const count = s.requests.filter(r => r[1] === "POST").length;
  await assert.rejects(s.make().run({ ...s.inputs, thumbnail: new Blob([new Uint8Array(3)], { type: "image/png" }) }), /exact same/);
  await assert.rejects(s.make({ revision: 208 }).run(s.inputs), /draft changed/);
  s.remote.files.video.parts = [{ partNumber: 1, offset: 0, byteLength: 3, sha256: "f".repeat(64) }];
  await assert.rejects(s.make().run(s.inputs), /fingerprints/);
  assert.equal(s.requests.filter(r => r[1] === "POST").length, count);
});
test("author staging UI is enabled but free or unknown paid mapping is denied", async () => {
  assert.equal(PRIVATE_UPLOADS_ENABLED, true);
  const s = setup(); await assert.rejects(s.make({ metadata: { ...metadata, priceTier: "free" } }).run(s.inputs), /paid courses only/);
  assert.equal(paidUploadCourse({ slug: "unknown", priceTier: "usd-4.99" }), false);
  assert.equal(s.requests.length, 0);
});
test("storage unavailable fails before any remote reservation", async () => {
  const s = setup(); await assert.rejects(s.make({ storage: { getItem: () => null, setItem: () => { throw Error("quota"); } } }).run(s.inputs), /quota/);
  assert.equal(s.requests.length, 0);
});
test("pause preserves acknowledged progress and reopen does not require media for status", async () => {
  const s = setup(); let uploader;
  uploader = s.make({ onProgress: r => { if (r.state === "uploading") uploader.pause(); } });
  const paused = await uploader.run(s.inputs); assert.equal(paused.state, "paused"); assert.equal(s.effects.length, 1);
  assert.equal((await s.make().inspect()).state, "paused");
  assert.equal((await s.make().run(s.inputs)).state, "staged");
});
test("binary execution forwards exact headers/no JSON and rejects fake success, handles auth loss", async () => {
  const calls = []; let status = 200, payload = { state: "receipt_recorded" };
  const api = new StudioAPI("/studio/api", async (url, options) => { calls.push({ url, ...options }); return new Response(JSON.stringify(payload), { status }); });
  api.csrfToken = "fixture-csrf"; const body = new Blob(["abc"]);
  await api.executeStagedOperation("/test", 2, body, "bytes 0-2/3");
  assert.equal(calls[0].body, body); assert.equal(calls[0].headers["X-Upload-Fence"], "2");
  assert.equal(calls[0].headers["Content-Range"], "bytes 0-2/3"); assert.equal(calls[0].headers["X-CSRF-Token"], "fixture-csrf");
  assert.equal(calls[0].redirect, "error"); assert.equal(calls[0].credentials, "same-origin");
  payload = {}; await assert.rejects(api.executeStagedOperation("/test", 2), /did not confirm/);
  let unauthorized = false; api.onUnauthorized = () => { unauthorized = true; }; status = 401;
  await assert.rejects(api.executeStagedOperation("/test", 2)); assert.equal(unauthorized, true);
});

test("staged PUT preserves the bounded 503 diagnostic without exposing response text", async () => {
  const api = new StudioAPI("/studio/api", async () => new Response(JSON.stringify({
    error: { code: "upload_unavailable", message: "provider secret response", details: "raw provider body" },
  }), { status: 503 }));
  await assert.rejects(api.executeStagedOperation("/test", 2), error => {
    assert.equal(error.status, 503);
    assert.equal(error.code, "upload_unavailable");
    assert.equal(error.message, "Upload paused: the upload service is temporarily unavailable (HTTP 503). Check progress before retrying.");
    assert.doesNotMatch(error.message, /provider|secret|raw/i);
    return true;
  });
});

test("staged PUT exposes only bounded 429 retry timing", async () => {
  const api = new StudioAPI("/studio/api", async () => new Response(JSON.stringify({ error: { code: "upload_body_busy" } }), { status: 429, headers: { "Retry-After": "2" } }));
  await assert.rejects(api.executeStagedOperation("/test", 2), error => {
    assert.equal(error.status, 429); assert.equal(error.retryAfterMilliseconds, 2000);
    assert.equal(error.message, "Upload paused: the upload service is busy (HTTP 429). Check progress before retrying.");
    return true;
  });
});
test("staged PUT preserves a valid HTTP-date Retry-After instead of shortening it", async () => {
  const future = new Date(Date.now() + 60500).toUTCString();
  const api = new StudioAPI("/studio/api", async () => new Response(JSON.stringify({ error: { code: "upload_body_busy" } }), { status: 429, headers: { "Retry-After": future } }));
  await assert.rejects(api.executeStagedOperation("/test", 2), error => {
    assert.equal(error.status, 429); assert.ok(error.retryAfterMilliseconds >= 59000 && error.retryAfterMilliseconds <= 60500);
    return true;
  });
});
test("staged PUT maps a non-Studio 503 without exposing raw response content", async () => {
  const api = new StudioAPI("/studio/api", async () => new Response("<html>provider secret response</html>", { status: 503 }));
  await assert.rejects(api.executeStagedOperation("/test", 2), error => {
    assert.equal(error.status, 503);
    assert.equal(error.code, "request_failed");
    assert.equal(error.message, "Upload paused: the upload service is temporarily unavailable (HTTP 503). Check progress before retrying.");
    assert.doesNotMatch(error.message, /provider|secret|raw|html/i);
    return true;
  });
});

test("retained completed files remain inspectable after write expiry without authorizing new effects", async () => {
  const s = setup();
  await s.make().run(s.inputs);
  const effects = s.effects.length, prepares = s.prepares.length;
  s.remote.blocked = true; // Expired reservation: receipts remain, no write permit.
  const record = await s.make().inspect();
  assert.equal(record.state, "staged");
  assert.ok(Object.values(record.progress).every(file => file.stored));
  await assert.rejects(s.make().run(s.inputs), /uncertain or expired/);
  assert.equal(s.effects.length, effects);
  assert.equal(s.prepares.length, prepares);
});

test("retained partial upload stays blocked after write expiry", async () => {
  const s = setup({ lostExecute: true });
  await assert.rejects(s.make().run(s.inputs), /lost execute/);
  s.remote.blocked = true;
  assert.equal((await s.make().inspect()).state, "blocked");
  assert.equal(s.effects.length, 1);
});

test('chapter upload recovery is isolated from sibling chapters and legacy course staging', async () => {
  const s = setup();
  const first = new StagedUpload({ api: s.api, storage: s.storage, actorID: 'author', courseID, revision: 207, metadata, chapterID: 'first' });
  const second = new StagedUpload({ api: s.api, storage: s.storage, actorID: 'author', courseID, revision: 207, metadata, chapterID: 'second' });
  first.save({ schema: 1, courseID, actorID: 'author', chapterID: 'first', state: 'paused' });
  assert.equal(first.load().chapterID, 'first');
  assert.equal(second.load(), null);
  assert.notEqual(first.key, second.key);
  const legacy = new StagedUpload({ api: s.api, storage: s.storage, actorID: 'author', courseID, revision: 207, metadata });
  assert.equal(legacy.load(), null);
});


test("revision restart preserves known idle predecessor and uses a separate slot", async () => {
  const s = setup({ lostExecute: true });
  const old = s.make({ chapterID: "first" });
  await assert.rejects(old.runLocked(s.inputs), /lost execute/);
  const saved = s.storage.getItem(old.key), next = s.make({ chapterID: "first", revision: 208 });
  const priorNavigator = globalThis.navigator;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_key, _opts, fn) => fn({}) } } });
  next.runLocked = async () => { next.save({ schema: 1, actorID: "author", courseID, chapterID: "first", draftRevision: 208, state: "reservation_unconfirmed" }); return "new"; };
  try {
    assert.equal(await next.restartForRevision(s.inputs), "new");
    assert.equal(s.storage.getItem(old.key), saved);
    assert.ok(s.storage.getItem(next.revisionKey));
  } finally { Object.defineProperty(globalThis, "navigator", { configurable: true, value: priorNavigator }); }
});
test("revision restart refuses unknown and uncertain predecessors without reserving", async () => {
  const s = setup({ lostReserve: true });
  const old = s.make({ chapterID: "first" });
  await assert.rejects(old.runLocked(s.inputs), /lost reserve/);
  const before = s.storage.getItem(old.key), next = s.make({ chapterID: "first", revision: 208 });
  const priorNavigator = globalThis.navigator;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_key, _opts, fn) => fn({}) } } });
  try {
    await assert.rejects(next.restartForRevision(s.inputs), /unconfirmed/);
    assert.equal(s.storage.getItem(old.key), before);
    assert.equal(s.storage.getItem(next.revisionKey), null);
  } finally { Object.defineProperty(globalThis, "navigator", { configurable: true, value: priorNavigator }); }
});

test("blocked predecessor fails closed without replacing saved progress", async () => {
  const s = setup({ lostExecute: true });
  const old = s.make({ chapterID: "first" }); await assert.rejects(old.runLocked(s.inputs));
  s.remote.blocked = true;
  const before = s.storage.getItem(old.key), next = s.make({ chapterID: "first", revision: 208 });
  const prior = globalThis.navigator;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_k, _opts, fn) => fn({}) } } });
  try {
    await assert.rejects(next.restartForRevision(s.inputs), /uncertain or still active/);
    assert.equal(s.storage.getItem(old.key), before); assert.equal(s.storage.getItem(next.revisionKey), null);
  } finally { Object.defineProperty(globalThis, "navigator", { configurable: true, value: prior }); }
});
test("chapter lock rejects a concurrent attempt without replacing the new slot", async () => {
  const s = setup({ lostExecute: true });
  const old = s.make({ chapterID: "first" }); await assert.rejects(old.runLocked(s.inputs));
  const one = s.make({ chapterID: "first", revision: 208 }), two = s.make({ chapterID: "first", revision: 208 });
  const prior = globalThis.navigator; let held = false, release;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_key, _opts, fn) => { if (held) return fn(null); held = true; try { return await fn({}); } finally { held = false; } } } } });
  let started; const entered = new Promise(resolve => started = resolve);
  one.runLocked = async () => { one.save({ schema: 1, actorID: "author", courseID, chapterID: "first", draftRevision: 208, state: "reservation_unconfirmed" }); started(); await new Promise(resolve => release = resolve); };
  try {
    const first = one.restartForRevision(s.inputs); await entered;
    await assert.rejects(two.restartForRevision(s.inputs), /Another Studio tab/);
    release(); await first;
    await assert.rejects(two.restartForRevision(s.inputs), /already exists/);
    assert.ok(s.storage.getItem(old.key)); assert.ok(s.storage.getItem(one.revisionKey));
  } finally { Object.defineProperty(globalThis, "navigator", { configurable: true, value: prior }); }
});

test("revision recovery rejects mismatched identity, prepared operations, and retained-record cap", async () => {
  const s = setup({ lostExecute: true }), old = s.make({ chapterID: "first" }); await assert.rejects(old.runLocked(s.inputs));
  const next = s.make({ chapterID: "first", revision: 208 }), before = s.storage.getItem(old.key), prior = globalThis.navigator;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_key, _opts, fn) => fn({}) } } });
  try {
    s.remote.title = "other"; await assert.rejects(next.restartForRevision(s.inputs), /identity/); s.remote.title = s.inputs.title;
    s.remote.operation = { token: { uploadID, fence: s.remote.revision }, intent: { kind: "video", action: "create_multipart" } };
    await assert.rejects(next.restartForRevision(s.inputs), /still active/); s.remote.operation = null;
    for (let i = 0; i < 11; i++) s.storage.setItem(`${old.baseKey}:revision:${100+i}`, before);
    await assert.rejects(next.restartForRevision(s.inputs), /limit/);
    assert.equal(s.storage.getItem(old.key), before); assert.equal(s.storage.getItem(next.revisionKey), null);
  } finally { Object.defineProperty(globalThis, "navigator", { configurable: true, value: prior }); }
});
test("storage failure when starting a new revision preserves old slot without new reservation", async () => {
  const s = setup({ lostExecute: true }), old = s.make({ chapterID: "first" }); await assert.rejects(old.runLocked(s.inputs));
  const before = s.storage.getItem(old.key), next = s.make({ chapterID: "first", revision: 208 }), postCount = s.requests.filter(r => r[1] === "POST").length;
  const prior = globalThis.navigator, set = s.storage.setItem;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_key, _opts, fn) => fn({}) } } });
  s.storage.setItem = (key, value) => { if (key === next.revisionKey) throw Error("quota"); set(key, value); };
  try {
    await assert.rejects(next.restartForRevision(s.inputs), /quota/);
    assert.equal(s.storage.getItem(old.key), before); assert.equal(s.storage.getItem(next.revisionKey), null);
    assert.equal(s.requests.filter(r => r[1] === "POST").length, postCount);
  } finally { Object.defineProperty(globalThis, "navigator", { configurable: true, value: prior }); }
});

test("contended chapter lock fails immediately without network or storage mutation, then permits retry", async () => {
  const s = setup(), u = s.make({chapterID:"first"}), prior=globalThis.navigator;
  let held=true, calls=0;
  Object.defineProperty(globalThis,"navigator",{configurable:true,value:{locks:{request:async (_key,options,fn)=>{assert.equal(options.ifAvailable,true);return fn(held ? null : {});}}}});
  try {
    await assert.rejects(u.run(s.inputs), /Another Studio tab/);
    await assert.rejects(u.inspect(), /Another Studio tab/);
    await assert.rejects(u.restartForRevision(s.inputs), /Another Studio tab/);
    assert.equal(s.requests.length,0);assert.equal(s.stored.size,0);
    held=false;u.runLocked=async()=>{calls++;return {state:'paused'}};
    assert.equal((await u.run(s.inputs)).state,'paused');assert.equal(calls,1);
  } finally { Object.defineProperty(globalThis,"navigator",{configurable:true,value:prior}); }
});
test("fingerprinting reports measured incremental video preparation", async () => {
  const s=setup(), progress=[], u=s.make({onPreparing:(done,total)=>progress.push([done,total])});
  await u.run(s.inputs);
  assert.deepEqual(progress,[[CHUNK_BYTES,CHUNK_BYTES+3],[CHUNK_BYTES+3,CHUNK_BYTES+3]]);
});


test("pause during fingerprinting prevents any reservation", async () => {
  const s=setup();let u;u=s.make({onPreparing:()=>u.pause()});
  await assert.rejects(u.run(s.inputs), /paused before any new operation/);
  assert.equal(s.requests.length,0);assert.equal(s.stored.size,0);
});
test("terminal recovery archives only this chapter pointer after read-only terminal confirmation", async () => {
  const s = setup(), prior = globalThis.navigator;
  // Real chapter IDs are author labels, not necessarily UUIDs; a stale 3.1
  // pointer must remain recoverable at a newer draft revision.
  const first = s.make({ chapterID: "editorial-g1", revision: 208 });
  first.save({ schema: 1, actorID: "author", courseID, chapterID: "editorial-g1", draftRevision: 207, title: s.inputs.title, uploadID, files: s.remote.files, state: "blocked" });
  s.remote.blocked = true; s.remote.operation = null;
  const originalRequest = s.api.request;
  s.api.request = async (path, options) => path.endsWith(`/uploads/${uploadID}`) && !path.endsWith('/operations')
    ? { uploadID, state: "released" } : originalRequest(path, options);
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_key, _opts, fn) => fn({}) } } });
  try {
    const result = await first.archiveTerminalPointer();
    assert.equal(s.storage.getItem(first.baseKey), null);
    assert.match(s.storage.getItem(result.backupKey), /"state":"terminal"/);
    const next = s.make({ chapterID: "second", revision: 208 }); let ran = false;
    next.runLocked = async () => { ran = true; return { state: "paused" }; };
    assert.deepEqual(await next.run(s.inputs), { state: "paused" });
    assert.equal(ran, true);
  } finally { s.api.request = originalRequest; Object.defineProperty(globalThis, "navigator", { configurable: true, value: prior }); }
});

test("terminal recovery retains a stalled nonterminal pointer when server release is absent", async () => {
  const s = setup(), prior = globalThis.navigator, upload = s.make({ chapterID: "editorial-g1" });
  upload.save({ schema: 1, actorID: "author", courseID, chapterID: "editorial-g1", draftRevision: 207, title: s.inputs.title, uploadID, files: s.remote.files, state: "blocked" });
  s.remote.blocked = true; s.remote.operation = null;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_key, _opts, fn) => fn({}) } } });
  try { await assert.rejects(upload.archiveTerminalPointer(), /retained for recovery/); assert.ok(s.storage.getItem(upload.baseKey)); }
  finally { Object.defineProperty(globalThis, "navigator", { configurable: true, value: prior }); }
});
test("terminal recovery refuses a genuine active operation and retains the pointer", async () => {
  const s = setup(), prior = globalThis.navigator, upload = s.make({ chapterID: "first" });
  upload.save({ schema: 1, actorID: "author", courseID, chapterID: "first", draftRevision: 207, title: s.inputs.title, uploadID, files: s.remote.files, state: "blocked" });
  s.remote.blocked = false; s.remote.operation = { token: { uploadID, fence: 0 }, intent: { kind: "video", action: "create_multipart" } };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { request: async (_key, _opts, fn) => fn({}) } } });
  try { await assert.rejects(upload.archiveTerminalPointer(), /not terminal/); assert.ok(s.storage.getItem(upload.baseKey)); }
  finally { Object.defineProperty(globalThis, "navigator", { configurable: true, value: prior }); }
});

test("inspection labels a prepared earlier operation active rather than offering a revision restart", async () => {
  const s = setup({ lostExecute: true }), old = s.make({ chapterID: "first" });
  await assert.rejects(old.runLocked(s.inputs), /lost execute/);
  s.remote.operation = { token: { uploadID, fence: s.remote.revision }, intent: { kind: "video", action: "create_multipart" } };
  const record = await old.inspectLocked();
  assert.equal(record.state, "active");
});
