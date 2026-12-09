// Runs the Worker against a fake GitHub (no network needed):
//   node --test test/
import test from "node:test";
import assert from "node:assert/strict";
import worker, { cleanTitle, parseJobId } from "../src/index.js";

const ENV = {
  GITHUB_TOKEN: "t0ken",
  GITHUB_OWNER: "me",
  GITHUB_REPO: "builds",
  GITHUB_REF: "main",
  WORKFLOW_FILE: "build.yml",
  KEY_SIGNING_SECRET: "s3cret",
  ALLOWED_ORIGINS: "https://editor.example.com",
  MAX_ACTIVE_JOBS: "2",
};
const ORIGIN = { Origin: "https://editor.example.com" };

// ---- fake GitHub ---------------------------------------------------------
function fakeGithub() {
  const gh = { releases: new Map(), runs: [], nextId: 1000, calls: [], dispatches: [], cancelled: [], deletedRuns: [], deletedReleases: [] };
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    const method = (init.method || "GET").toUpperCase();
    gh.calls.push(method + " " + url.host + url.pathname);
    const j = (data, status = 200) => new Response(status === 204 ? null : JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
    let m;
    if (url.host === "blob.example") {
      assert.equal(init.headers && init.headers.Authorization, undefined, "token must NOT be sent to the storage URL");
      return new Response("APKBYTES", { status: 200, headers: { "Content-Length": "8" } });
    }
    assert.equal(init.headers.Authorization, "Bearer t0ken");
    if (url.host === "uploads.github.com" && (m = /releases\/(\d+)\/assets$/.exec(url.pathname))) {
      assert.equal(init.headers["Content-Length"], "9");
      const rel = gh.releases.get(m[1]);
      const asset = { id: ++gh.nextId, name: url.searchParams.get("name"), state: "uploaded" };
      rel.assets.push(asset);
      return j(asset, 201);
    }
    if (method === "POST" && url.pathname === "/repos/me/builds/releases") {
      const b = JSON.parse(init.body);
      const rel = { id: ++gh.nextId, ...b, assets: [], created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
      gh.releases.set(String(rel.id), rel);
      return j(rel, 201);
    }
    if (method === "GET" && url.pathname === "/repos/me/builds/releases") return j([...gh.releases.values()]);
    if ((m = /^\/repos\/me\/builds\/releases\/(\d+)$/.exec(url.pathname))) {
      const rel = gh.releases.get(m[1]);
      if (!rel) return j({}, 404);
      if (method === "DELETE") { gh.releases.delete(m[1]); gh.deletedReleases.push(m[1]); return j(null, 204); }
      return j(rel);
    }
    if ((m = /^\/repos\/me\/builds\/releases\/assets\/(\d+)$/.exec(url.pathname))) {
      return new Response(null, { status: 302, headers: { Location: "https://blob.example/file" } });
    }
    if (method === "POST" && url.pathname.endsWith("/dispatches")) { gh.dispatches.push(JSON.parse(init.body)); return j(null, 204); }
    if (method === "GET" && url.pathname.endsWith("/runs")) return j({ workflow_runs: gh.runs });
    if (method === "POST" && /runs\/\d+\/cancel$/.test(url.pathname)) { gh.cancelled.push(url.pathname); return j({}, 202); }
    if (method === "DELETE" && /actions\/runs\/\d+$/.test(url.pathname)) { gh.deletedRuns.push(url.pathname); return j(null, 204); }
    throw new Error("unexpected GitHub call " + method + " " + url);
  };
  gh.restore = () => { globalThis.fetch = real; };
  return gh;
}

const ctx = () => { const p = []; return { waitUntil: (x) => p.push(x), done: () => Promise.all(p) }; };
const call = (path, init = {}, env = ENV, c = ctx()) => worker.fetch(new Request("https://w.example" + path, init), env, c);
async function getKey() {
  const r = await call("/api/v1/keys", { method: "POST", headers: ORIGIN });
  assert.equal(r.status, 200);
  return (await r.json()).apiKey;
}
const zipInit = (key, extra = {}) => ({ method: "POST", headers: { ...ORIGIN, "X-Api-Key": key, "Content-Type": "application/zip", "Content-Length": "9" }, body: "PK\x03\x04zipzz", duplex: "half", ...extra });

test("helpers", () => {
  assert.equal(cleanTitle("  My\u0000 Game \n\n 2  "), "My Game 2");
  assert.equal(cleanTitle(""), "Game");
  assert.equal(cleanTitle("x".repeat(200)).length, 60);
  assert.deepEqual(parseJobId("123_abcdef"), { releaseId: "123", rand: "abcdef" });
  assert.equal(parseJobId("../etc"), null);
});

test("health + CORS + auth", async () => {
  const gh = fakeGithub();
  try {
  const h = await call("/api/healthz");
  assert.deepEqual(await h.json(), { ok: true, configured: true, missing: [] });
  const pre = await call("/api/v1/build", { method: "OPTIONS", headers: ORIGIN });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get("Access-Control-Allow-Origin"), ORIGIN.Origin);
  assert.match(pre.headers.get("Access-Control-Allow-Headers"), /X-Api-Key/);
  assert.equal((await call("/api/v1/keys", { method: "POST", headers: { Origin: "https://evil.example" } })).status, 403);
  assert.equal((await call("/api/v1/build/1_abcdef")).status, 401);
  assert.equal((await call("/api/v1/build/1_abcdef", { headers: { "X-Api-Key": "rk1.9999999999999.a.bad" } })).status, 401);
  const key = await getKey();
  assert.equal((await call("/api/v1/build/1_abcdef", { headers: { "X-Api-Key": key } })).status, 200); // unknown job -> cancelled view
  // expired key
  const expired = "rk1." + (Date.now() - 1000) + ".n.sig";
  assert.equal((await call("/api/v1/build/1_abcdef", { headers: { "X-Api-Key": expired } })).status, 401);
  // permanent key
  assert.equal((await call("/api/v1/build/1_abcdef", { headers: { "X-Api-Key": "perm" } }, { ...ENV, SERVICE_API_KEY: "perm" })).status, 200);
  } finally { gh.restore(); }
});

test("full happy path: upload -> dispatch -> status -> download -> confirm deletes", async () => {
  const gh = fakeGithub();
  try {
    const key = await getKey();
    const c = ctx();
    const create = await call("/api/v1/build?name=" + encodeURIComponent("Cool Game") + "&target=linux", zipInit(key), ENV, c);
    assert.equal(create.status, 202);
    const ticket = await create.json();
    assert.equal(ticket.job.status, "queued");
    assert.match(ticket.statusUrl, /^\/api\/v1\/build\/\d+_[a-z0-9]+$/);
    assert.equal(ticket.cancelUrl, ticket.statusUrl);

    const d = gh.dispatches[0];
    assert.equal(d.ref, "main");
    assert.equal(d.inputs.target, "linux");
    assert.equal(d.inputs.title, "Cool Game");
    assert.equal(d.inputs.job_id, ticket.job.id);

    const rel = [...gh.releases.values()][0];
    assert.equal(rel.draft, true, "job releases are drafts (never public)");
    assert.equal(rel.assets[0].name, "input.zip");

    // workflow starts building
    rel.body = JSON.stringify({ target: "linux", status: "building", message: "Packaging AppImage", progress: 70 });
    const st = await (await call(ticket.statusUrl, { headers: { "X-Api-Key": key } })).json();
    assert.equal(st.job.status, "building");
    assert.equal(st.job.message, "Packaging AppImage");
    assert.equal(st.job.downloadUrl, null);

    // download before done -> 202
    assert.equal((await call(ticket.statusUrl + "/download", { headers: { "X-Api-Key": key } })).status, 202);

    // workflow finishes
    rel.assets.push({ id: 7777, name: "output.AppImage", state: "uploaded" });
    rel.body = JSON.stringify({ target: "linux", status: "completed" });
    await new Promise((r) => setTimeout(r, 3100)); // status cache TTL
    const done = await (await call(ticket.statusUrl, { headers: { "X-Api-Key": key } })).json();
    assert.equal(done.job.status, "completed");
    assert.equal(done.job.downloadUrl, ticket.statusUrl + "/download");

    const dl = await call(done.job.downloadUrl, { headers: { "X-Api-Key": key } });
    assert.equal(dl.status, 200);
    assert.equal(await dl.text(), "APKBYTES");
    assert.match(dl.headers.get("Content-Disposition"), /game\.AppImage/);

    // editor confirms delivery -> everything is deleted
    gh.runs.push({ id: 55, display_title: "build " + ticket.job.id, status: "completed", conclusion: "success" });
    const c2 = ctx();
    const conf = await call(ticket.statusUrl + "/confirm-delivery", { method: "POST", headers: { "X-Api-Key": key } }, ENV, c2);
    assert.equal(conf.status, 204);
    await c2.done();
    assert.equal(gh.releases.size, 0, "release + all its files are gone");
    assert.deepEqual(gh.deletedRuns, ["/repos/me/builds/actions/runs/55"], "run logs deleted too");
    // second confirm is harmless, and the file can't be fetched again
    assert.equal((await call(ticket.statusUrl + "/confirm-delivery", { method: "POST", headers: { "X-Api-Key": key } })).status, 204);
    assert.equal((await call(ticket.statusUrl + "/download", { headers: { "X-Api-Key": key } })).status, 410);
  } finally { gh.restore(); }
});

test("failure is reported and cancel is idempotent + cancels the run", async () => {
  const gh = fakeGithub();
  try {
    const key = await getKey();
    const ticket = await (await call("/api/v1/build?name=G", zipInit(key))).json();
    const rel = [...gh.releases.values()][0];
    rel.body = JSON.stringify({ target: "android", status: "failed", error: "Gradle exploded" });
    await new Promise((r) => setTimeout(r, 3100));
    const st = await (await call(ticket.statusUrl, { headers: { "X-Api-Key": key } })).json();
    assert.equal(st.job.status, "failed");
    assert.equal(st.job.error, "Gradle exploded");
    assert.equal((await call(ticket.statusUrl + "/download", { headers: { "X-Api-Key": key } })).status, 422);

    // cancel a running job
    const t2 = await (await call("/api/v1/build?name=G2", zipInit(key))).json();
    gh.runs.push({ id: 66, display_title: "build " + t2.job.id, status: "in_progress", conclusion: null });
    const c = ctx();
    const del = await call(t2.statusUrl, { method: "DELETE", headers: { "X-Api-Key": key } }, ENV, c);
    assert.equal(del.status, 204);
    assert.deepEqual(gh.cancelled, ["/repos/me/builds/actions/runs/66/cancel"]);
    assert.equal(gh.releases.size, 1);
    assert.equal((await call(t2.statusUrl, { method: "DELETE", headers: { "X-Api-Key": key } })).status, 204);
  } finally { gh.restore(); }
});

test("rejects bad uploads and enforces the concurrency cap", async () => {
  const gh = fakeGithub();
  try {
    const key = await getKey();
    assert.equal((await call("/api/v1/build", zipInit(key, { headers: { ...ORIGIN, "X-Api-Key": key, "Content-Type": "text/plain", "Content-Length": "9" } }))).status, 415);
    assert.equal((await call("/api/v1/build", zipInit(key, { headers: { ...ORIGIN, "X-Api-Key": key, "Content-Type": "application/zip", "Content-Length": String(200 * 1048576) } }))).status, 413);
    assert.equal((await call("/api/v1/build?target=windows", zipInit(key))).status, 400);
    assert.equal((await call("/api/v1/build", zipInit(key))).status, 202);
    assert.equal((await call("/api/v1/build", zipInit(key))).status, 202);
    assert.equal((await call("/api/v1/build", zipInit(key))).status, 429, "MAX_ACTIVE_JOBS=2");
  } finally { gh.restore(); }
});

test("a failed dispatch cleans the upload up", async () => {
  const gh = fakeGithub();
  const inner = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if ((init.method || "GET") === "POST" && url.pathname.endsWith("/dispatches")) return new Response("nope", { status: 404 });
    return inner(input, init);
  };
  try {
    const key = await getKey();
    const c = ctx();
    const r = await call("/api/v1/build", zipInit(key), ENV, c);
    assert.equal(r.status, 502);
    await c.done();
    assert.equal(gh.releases.size, 0);
  } finally { gh.restore(); }
});

test("cron sweeper removes stale and finished jobs, keeps fresh ones", async () => {
  const gh = fakeGithub();
  try {
    const old = new Date(Date.now() - 60 * 60000).toISOString();
    const recent = new Date(Date.now() - 20 * 60000).toISOString();
    const fresh = new Date().toISOString();
    const mk = (id, created, updated, body) => gh.releases.set(String(id), { id, name: "job-aaaaaa" + id, draft: true, assets: [], created_at: created, updated_at: updated, body: JSON.stringify(body) });
    mk(1, old, old, { status: "building" });                       // stale -> delete
    mk(2, recent, recent, { status: "completed" });                // finished + idle -> delete
    mk(3, fresh, fresh, { status: "building" });                   // keep
    mk(4, recent, fresh, { status: "completed" });                 // just finished -> keep
    gh.releases.set("9", { id: 9, name: "v1.0", draft: false, assets: [], created_at: old, updated_at: old }); // not a job -> never touch
    gh.runs.push({ id: 1, status: "completed", updated_at: old }, { id: 2, status: "in_progress", updated_at: old });
    const c = ctx();
    await worker.scheduled({}, ENV, c);
    await c.done();
    assert.deepEqual([...gh.releases.keys()].sort(), ["3", "4", "9"]);
    assert.deepEqual(gh.deletedRuns, ["/repos/me/builds/actions/runs/1"]);
  } finally { gh.restore(); }
});
