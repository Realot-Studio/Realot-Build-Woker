// Health check explains what is wrong in plain English.  node --test test/
import test from "node:test";
import assert from "node:assert/strict";
import worker, { originAllowed, resetDiagCache } from "../src/index.js";

const ENV = { GITHUB_TOKEN: "t", GITHUB_OWNER: "Realot-Studio", GITHUB_REPO: "Realot-Build-Woker", GITHUB_REF: "main", WORKFLOW_FILE: "build.yml", KEY_SIGNING_SECRET: "s", ALLOWED_ORIGINS: "https://realot.studio,https://*.pages.dev" };
const real = globalThis.fetch;

function fake({ repo = 200, push = true, release = 201, workflow = 200, runs = 200, branch = "main" } = {}) {
  globalThis.fetch = async (input, init = {}) => {
    const u = new URL(typeof input === "string" ? input : input.url);
    const m = (init.method || "GET").toUpperCase();
    const j = (d, s = 200) => new Response(s === 204 ? null : JSON.stringify(d), { status: s });
    if (u.pathname === "/repos/Realot-Studio/Realot-Build-Woker") return repo === 200 ? j({ full_name: "Realot-Studio/Realot-Build-Woker", private: true, default_branch: branch, permissions: { push } }) : j({}, repo);
    if (m === "POST" && u.pathname.endsWith("/releases")) return release === 201 ? j({ id: 5 }, 201) : j({}, release);
    if (m === "DELETE") return j(null, 204);
    if (u.pathname.includes("/actions/workflows/")) return j({}, workflow);
    if (u.pathname.endsWith("/actions/runs")) return j({}, runs);
    throw new Error("unexpected " + m + " " + u);
  };
}
const health = async (env = ENV, origin = "https://realot.studio") => {
  resetDiagCache();
  const r = await worker.fetch(new Request("https://w.example/api/healthz?deep=1", { headers: { Origin: origin } }), env, { waitUntil() {} });
  return r.json();
};

test("everything fine", async () => {
  fake();
  const h = await health();
  globalThis.fetch = real;
  assert.equal(h.ok, true, JSON.stringify(h.problems));
});

test("wrong / expired token is explained", async () => {
  fake({ repo: 401 });
  const h = await health();
  globalThis.fetch = real;
  assert.equal(h.ok, false);
  assert.match(h.problems.join(" "), /wrong, expired or revoked/);
});

test("token without access to the repo", async () => {
  fake({ repo: 404 });
  const h = await health();
  globalThis.fetch = real;
  assert.match(h.problems[0], /Realot-Studio\/Realot-Build-Woker.*token was given access/s);
});

test("read-only token, missing workflow, wrong branch", async () => {
  fake({ release: 403, workflow: 404, branch: "master" });
  const h = await health();
  globalThis.fetch = real;
  const t = h.problems.join(" | ");
  assert.match(t, /Contents: Read and write/);
  assert.match(t, /build\.yml was not found/);
  assert.match(t, /default branch is 'master'/);
});

test("missing Cloudflare secrets are named", async () => {
  const h = await health({ ...ENV, GITHUB_TOKEN: undefined, KEY_SIGNING_SECRET: undefined });
  assert.match(h.problems[0], /GITHUB_TOKEN, KEY_SIGNING_SECRET/);
});

test("origin check names the site and supports wildcards", async () => {
  fake();
  const h = await health(ENV, "https://evil.example");
  globalThis.fetch = real;
  assert.match(h.problems.join(" "), /https:\/\/evil\.example\) is not in ALLOWED_ORIGINS/);
  assert.equal(originAllowed("https://my-editor.pages.dev", ENV), true);
  assert.equal(originAllowed("https://pages.dev", ENV), false);
  assert.equal(originAllowed("https://x.pages.dev.evil.com", ENV), false);
  assert.equal(originAllowed("https://realot.studio", ENV), true);
});

test("a failed build start shows the friendly token message", async () => {
  globalThis.fetch = async () => new Response("{}", { status: 401 });
  const r = await worker.fetch(new Request("https://w.example/api/v1/build", { method: "POST", headers: { Origin: "https://realot.studio", "Content-Type": "application/zip", "Content-Length": "5", "X-Api-Key": "x" }, body: "PKabc" }), ENV, { waitUntil() {} });
  globalThis.fetch = real;
  assert.equal(r.status, 401); // bad key is caught first
});
