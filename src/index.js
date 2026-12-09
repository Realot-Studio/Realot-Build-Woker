/**
 * Realot build bridge — Cloudflare Worker.
 *
 *   Engine (browser)  ──zip──▶  this Worker  ──▶  GitHub (draft release + Actions run)
 *                     ◀─apk/AppImage──            ◀── workflow uploads the result
 *
 * It speaks the exact API the engine already uses (see
 * project/editor/export/ANDROID_EXPORT_CONTRACT.md), so the editor only needs
 * the new service URL:
 *
 *   GET    /api/healthz
 *   POST   /api/v1/keys                         -> temporary key (48 h)
 *   POST   /api/v1/build?name=..&target=android|linux   (body: game zip)
 *   GET    /api/v1/build/:id                    -> status (also the heartbeat)
 *   GET    /api/v1/build/:id/download           -> the finished file
 *   POST   /api/v1/build/:id/confirm-delivery   -> delete everything now
 *   DELETE /api/v1/build/:id                    -> cancel + delete everything
 *
 * The Worker keeps NO database. A job is a *draft GitHub release* in the
 * build repo (private to people with push access, never published):
 *   release name  = "job-<random>"
 *   asset         = input.zip   (deleted by the workflow as soon as it is read)
 *   asset         = output.apk / output.AppImage (the result)
 *   release body  = JSON status written by the workflow
 * Deleting the release deletes every file of the job. That happens
 *   1. right after the editor confirms it has the file,
 *   2. on cancel / failure,
 *   3. by the cron sweeper for anything left behind (see scheduled()).
 */

const GH_API = "https://api.github.com";
const GH_UPLOADS = "https://uploads.github.com";
const API_VERSION = "2022-11-28";

const TARGETS = {
  android: { ext: "apk", mime: "application/vnd.android.package-archive", suffix: "android.apk" },
  linux: { ext: "AppImage", mime: "application/octet-stream", suffix: "linux.AppImage" },
};

const KEY_TTL_MS = 48 * 60 * 60 * 1000;
const DEFAULTS = {
  MAX_ZIP_MB: 90, // Workers free plan accepts request bodies up to 100 MB
  MAX_ACTIVE_JOBS: 4, // builds allowed at the same time (protects your Actions minutes)
  DONE_TTL_MIN: 15, // finished/failed jobs are swept after this long
  STALE_TTL_MIN: 45, // anything older than this is swept no matter what
};

// ---------------------------------------------------------------- helpers

function num(env, name) {
  const v = Number(env[name]);
  return Number.isFinite(v) && v > 0 ? v : DEFAULTS[name];
}

const enc = new TextEncoder();

function b64url(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}

function safeEqual(a, b) {
  a = String(a);
  b = String(b);
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function randomId(bytes = 6) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return b64url(a).replace(/[-_]/g, "x").toLowerCase();
}

function cleanTitle(raw) {
  const t = String(raw || "")
    .normalize("NFC")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return t || "Game";
}

function parseOrigins(env) {
  return String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

function originAllowed(origin, env) {
  const list = parseOrigins(env);
  if (list.includes("*")) return true;
  if (!origin) return false;
  if (list.includes(origin)) return true;
  // wildcard entries such as  https://*.pages.dev
  return list.some((entry) => {
    const m = /^(https?:\/\/)\*\.([^/*]+)$/.exec(entry);
    if (!m) return false;
    try {
      const u = new URL(origin);
      return (u.protocol + "//") === m[1] && u.hostname.endsWith("." + m[2]) && !u.port;
    } catch (_) {
      return false;
    }
  });
}

function originProblem(origin) {
  return "This site (" + (origin || "unknown origin") + ") is not in ALLOWED_ORIGINS. Add exactly that address to the ALLOWED_ORIGINS variable in the Cloudflare Worker and deploy again.";
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const h = {
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Api-Key",
    "Access-Control-Expose-Headers": "Content-Disposition, Content-Length",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (parseOrigins(env).includes("*")) h["Access-Control-Allow-Origin"] = "*";
  else if (originAllowed(origin, env)) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

function json(data, status, cors, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors, ...extra },
  });
}

/** Plain-English explanation of a failed GitHub call, so problems are easy to fix. */
function explainGitHub(env, status, doing) {
  const repo = env.GITHUB_OWNER + "/" + env.GITHUB_REPO;
  if (status === 401) {
    return "GitHub rejected the token (401) while " + doing + ". The GITHUB_TOKEN secret in Cloudflare is wrong, expired or revoked. Create a new fine-grained token and update that secret.";
  }
  if (status === 403) {
    return "GitHub refused (403) while " + doing + ". The token needs 'Contents: Read and write' and 'Actions: Read and write' on " + repo + " (or GitHub's rate limit was hit; wait a few minutes).";
  }
  if (status === 404) {
    return "GitHub says 'not found' (404) while " + doing + ". Check GITHUB_OWNER / GITHUB_REPO (now " + repo + "), that the token was given access to that repo, and that .github/workflows/" + (env.WORKFLOW_FILE || "build.yml") + " exists on the " + (env.GITHUB_REF || "main") + " branch.";
  }
  if (status === 422) {
    return "GitHub rejected the request (422) while " + doing + ". The workflow file may be missing its 'workflow_dispatch' trigger, or the branch name in GITHUB_REF is wrong.";
  }
  return "GitHub returned an error (" + status + ") while " + doing + ".";
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ------------------------------------------------------------ authentication

async function issueKey(env) {
  const exp = Date.now() + KEY_TTL_MS;
  const payload = exp + "." + randomId(8);
  const sig = await hmac(env.KEY_SIGNING_SECRET, payload);
  return { apiKey: "rk1." + payload + "." + sig, expiresAt: new Date(exp).toISOString() };
}

async function keyIsValid(key, env) {
  if (!key) return false;
  if (env.SERVICE_API_KEY && safeEqual(key, env.SERVICE_API_KEY)) return true;
  const parts = String(key).split(".");
  if (parts.length !== 4 || parts[0] !== "rk1") return false;
  const [, exp, nonce, sig] = parts;
  if (!(Number(exp) > Date.now())) return false;
  const expected = await hmac(env.KEY_SIGNING_SECRET, exp + "." + nonce);
  return safeEqual(sig, expected);
}

// ---------------------------------------------------------------- GitHub

function repoPath(env) {
  return "/repos/" + env.GITHUB_OWNER + "/" + env.GITHUB_REPO;
}

async function gh(env, path, init = {}, base = GH_API) {
  const headers = {
    Authorization: "Bearer " + env.GITHUB_TOKEN,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": API_VERSION,
    "User-Agent": "realot-build-bridge",
    ...(typeof init.body === "string" ? { "Content-Type": "application/json" } : {}),
    ...(init.headers || {}),
  };
  return fetch(base + path, { ...init, headers });
}

async function ghJson(env, path, init) {
  const res = await gh(env, path, init);
  if (!res.ok) {
    throw new HttpError(502, explainGitHub(env, res.status, (init && init.method === "POST" ? "creating the job" : "reading the build repo")));
  }
  return res.status === 204 ? null : res.json();
}

function parseJobId(id) {
  const m = /^(\d{1,15})_([a-z0-9]{6,20})$/.exec(String(id || ""));
  return m ? { releaseId: m[1], rand: m[2] } : null;
}

/** Returns the draft release for a job id, or null if it is gone / not ours. */
async function getJobRelease(env, id) {
  const parsed = parseJobId(id);
  if (!parsed) return null;
  const res = await gh(env, repoPath(env) + "/releases/" + parsed.releaseId);
  if (res.status === 404) return null;
  if (!res.ok) throw new HttpError(502, explainGitHub(env, res.status, "reading the job"));
  const rel = await res.json();
  if (rel.name !== "job-" + parsed.rand || rel.draft !== true) return null;
  return rel;
}

function readBody(rel) {
  try {
    const b = JSON.parse(rel.body || "{}");
    return b && typeof b === "object" ? b : {};
  } catch (_) {
    return {};
  }
}

function outputAsset(rel) {
  return (rel.assets || []).find((a) => /^output\./.test(a.name) && a.state === "uploaded") || null;
}

async function deleteRelease(env, releaseId) {
  const res = await gh(env, repoPath(env) + "/releases/" + releaseId, { method: "DELETE" });
  if (!res.ok && res.status !== 404) throw new HttpError(502, explainGitHub(env, res.status, "deleting the job"));
}

async function findRun(env, jobId) {
  const res = await gh(
    env,
    repoPath(env) + "/actions/workflows/" + encodeURIComponent(env.WORKFLOW_FILE || "build.yml") + "/runs?event=workflow_dispatch&per_page=30"
  );
  if (!res.ok) return null;
  const data = await res.json();
  return (data.workflow_runs || []).find((r) => r.display_title === "build " + jobId) || null;
}

async function deleteRun(env, runId) {
  await gh(env, repoPath(env) + "/actions/runs/" + runId, { method: "DELETE" }).catch(() => {});
}

// --------------------------------------------------------- status computing

// Small per-isolate cache so a polling editor can't burn the GitHub rate limit.
const statusCache = new Map();
const STATUS_TTL_MS = 3000;

function view(id, job) {
  const base = "/api/v1/build/" + id;
  return {
    job: { id, ...job, statusUrl: base, cancelUrl: base },
    statusUrl: base,
    cancelUrl: base,
    downloadUrl: job.status === "completed" ? base + "/download" : null,
  };
}

async function computeStatus(env, id) {
  const rel = await getJobRelease(env, id);
  if (!rel) {
    return { status: "cancelled", progress: 0, message: "Build not found (it finished, was cancelled, or expired).", error: "This build no longer exists on the server.", downloadUrl: null };
  }
  const body = readBody(rel);
  const target = body.target === "linux" ? "linux" : "android";
  const out = outputAsset(rel);

  if (body.status === "completed" && out) {
    return { status: "completed", progress: 100, message: "Build finished.", error: null, downloadUrl: "/api/v1/build/" + id + "/download", target };
  }
  if (body.status === "failed") {
    return { status: "failed", progress: 100, message: "Build failed.", error: body.error || "The build failed.", downloadUrl: null, target };
  }

  // Still going — or the workflow died without saying so. Look at the run,
  // but not on every poll.
  const ageMs = Date.now() - Date.parse(rel.created_at);
  if (ageMs > 20000) {
    const key = "run:" + id;
    const cached = statusCache.get(key);
    let run = cached && Date.now() - cached.at < 10000 ? cached.run : undefined;
    if (run === undefined) {
      run = await findRun(env, id);
      statusCache.set(key, { at: Date.now(), run });
    }
    if (run && run.status === "completed") {
      if (run.conclusion === "cancelled") {
        return { status: "cancelled", progress: 0, message: "Build cancelled.", error: "The build was cancelled.", downloadUrl: null, target };
      }
      if (run.conclusion !== "success") {
        return { status: "failed", progress: 100, message: "Build failed.", error: "The build run ended with '" + run.conclusion + "'. Check the Actions tab of your build repo.", downloadUrl: null, target };
      }
      // success but the status isn't written yet: report as finishing.
    }
  }
  const queued = !body.status || body.status === "queued";
  return {
    status: queued ? "queued" : "building",
    progress: Number.isFinite(body.progress) ? body.progress : queued ? 5 : 30,
    message: body.message || (queued ? "Waiting for a GitHub build machine…" : "Building…"),
    error: null,
    downloadUrl: null,
    target,
  };
}

async function getStatus(env, id) {
  const hit = statusCache.get(id);
  if (hit && Date.now() - hit.at < STATUS_TTL_MS) return hit.value;
  const value = await computeStatus(env, id);
  statusCache.set(id, { at: Date.now(), value });
  if (statusCache.size > 200) {
    for (const [k, v] of statusCache) if (Date.now() - v.at > 60000) statusCache.delete(k);
  }
  return value;
}

// ------------------------------------------------------------------ routes

async function handleKeys(request, env, cors) {
  const origin = request.headers.get("Origin");
  if (!originAllowed(origin, env)) throw new HttpError(403, originProblem(origin));
  await rateLimit(request, env);
  return json(await issueKey(env), 200, cors);
}

async function rateLimit(request, env) {
  if (!env.RATE_LIMITER) return;
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const { success } = await env.RATE_LIMITER.limit({ key: ip });
  if (!success) throw new HttpError(429, "Too many requests. Wait a minute and try again.");
}

async function listJobReleases(env) {
  const res = await ghJson(env, repoPath(env) + "/releases?per_page=100");
  return (res || []).filter((r) => r.draft && /^job-/.test(r.name || ""));
}

async function handleCreateBuild(request, env, ctx, cors) {
  const origin = request.headers.get("Origin");
  if (!originAllowed(origin, env)) throw new HttpError(403, originProblem(origin));
  await rateLimit(request, env);

  const url = new URL(request.url);
  const target = (url.searchParams.get("target") || "android").toLowerCase();
  if (!TARGETS[target]) throw new HttpError(400, "Unknown target '" + target + "'. Use android or linux.");
  const title = cleanTitle(url.searchParams.get("name"));

  const ctype = (request.headers.get("Content-Type") || "").toLowerCase();
  if (!ctype.startsWith("application/zip") && !ctype.startsWith("application/x-zip")) {
    throw new HttpError(415, "Send the game as a ZIP (Content-Type: application/zip).");
  }
  const length = Number(request.headers.get("Content-Length"));
  if (!Number.isFinite(length) || length <= 0) throw new HttpError(411, "Content-Length is required.");
  const maxBytes = num(env, "MAX_ZIP_MB") * 1024 * 1024;
  if (length > maxBytes) throw new HttpError(413, "The game ZIP is " + (length / 1048576).toFixed(1) + " MB; the limit is " + num(env, "MAX_ZIP_MB") + " MB.");
  if (!request.body) throw new HttpError(400, "Empty request body.");

  // Cost guard: only so many builds at once.
  const jobs = await listJobReleases(env);
  const live = jobs.filter((r) => Date.now() - Date.parse(r.created_at) < num(env, "STALE_TTL_MIN") * 60000);
  if (live.length >= num(env, "MAX_ACTIVE_JOBS")) {
    throw new HttpError(429, "The build service is busy right now. Try again in a few minutes.");
  }

  const rand = randomId(6);
  const rel = await ghJson(env, repoPath(env) + "/releases", {
    method: "POST",
    body: JSON.stringify({
      tag_name: "job-" + rand,
      name: "job-" + rand,
      draft: true,
      prerelease: true,
      body: JSON.stringify({ target, status: "queued", message: "Waiting for a GitHub build machine…", progress: 5 }),
    }),
  });
  const jobId = rel.id + "_" + rand;

  try {
    const up = await gh(
      env,
      repoPath(env) + "/releases/" + rel.id + "/assets?name=input.zip",
      { method: "POST", headers: { "Content-Type": "application/zip", "Content-Length": String(length) }, body: request.body },
      GH_UPLOADS
    );
    if (!up.ok) throw new HttpError(502, explainGitHub(env, up.status, "uploading your game"));
    const asset = await up.json();

    const dispatch = await gh(
      env,
      repoPath(env) + "/actions/workflows/" + encodeURIComponent(env.WORKFLOW_FILE || "build.yml") + "/dispatches",
      {
        method: "POST",
        body: JSON.stringify({
          ref: env.GITHUB_REF || "main",
          inputs: { job_id: jobId, release_id: String(rel.id), input_asset_id: String(asset.id), target, title },
        }),
      }
    );
    if (dispatch.status !== 204 && dispatch.status !== 200) {
      throw new HttpError(502, explainGitHub(env, dispatch.status, "starting the build"));
    }
  } catch (err) {
    ctx.waitUntil(deleteRelease(env, rel.id).catch(() => {}));
    throw err;
  }

  return json(view(jobId, { status: "queued", progress: 5, message: "Build queued…", error: null, downloadUrl: null }), 202, cors);
}

async function handleStatus(env, id, cors) {
  const s = await getStatus(env, id);
  const { target: _t, ...job } = s;
  return json(view(id, job), 200, cors);
}

async function handleDownload(env, id, cors) {
  const rel = await getJobRelease(env, id);
  if (!rel) return json({ error: "This build no longer exists (already downloaded or expired)." }, 410, cors);
  const body = readBody(rel);
  if (body.status === "failed") return json({ error: body.error || "The build failed." }, 422, cors);
  const out = outputAsset(rel);
  if (!out || body.status !== "completed") return json({ error: "The build is not finished yet." }, 202, cors);

  const first = await gh(env, repoPath(env) + "/releases/assets/" + out.id, { headers: { Accept: "application/octet-stream" }, redirect: "manual" });
  let file = first;
  if (first.status >= 300 && first.status < 400 && first.headers.get("Location")) {
    // The signed storage URL must be fetched WITHOUT our token.
    file = await fetch(first.headers.get("Location"));
  }
  if (!file.ok) throw new HttpError(502, explainGitHub(env, file.status, "fetching the finished build"));

  const target = TARGETS[body.target] || TARGETS.android;
  const headers = {
    "Content-Type": target.mime,
    "Content-Disposition": 'attachment; filename="game.' + target.ext + '"',
    "Cache-Control": "no-store",
    ...cors,
  };
  const len = file.headers.get("Content-Length");
  if (len) headers["Content-Length"] = len;
  return new Response(file.body, { status: 200, headers });
}

async function wipeJob(env, id, ctx) {
  const parsed = parseJobId(id);
  if (!parsed) return;
  const rel = await getJobRelease(env, id);
  if (!rel) return;
  // Stop a run that is still going, then delete the files, then the run.
  const run = await findRun(env, id);
  if (run && run.status !== "completed") {
    await gh(env, repoPath(env) + "/actions/runs/" + run.id + "/cancel", { method: "POST" }).catch(() => {});
  }
  await deleteRelease(env, rel.id);
  statusCache.delete(id);
  statusCache.delete("run:" + id);
  if (run) ctx.waitUntil(deleteRun(env, run.id));
}

// ------------------------------------------------------------- diagnostics

function missingConfig(env) {
  return ["GITHUB_TOKEN", "GITHUB_OWNER", "GITHUB_REPO", "KEY_SIGNING_SECRET"].filter((k) => !env[k]);
}

let diagCache = null;
function resetDiagCache() {
  diagCache = null;
}

/**
 * Checks everything a build needs and explains each problem in plain English:
 * settings present, token valid, repo reachable, write access, workflow file,
 * Actions permission, and that this caller's site is allowed.
 */
async function diagnose(env, request) {
  const origin = request.headers.get("Origin");
  const checks = [];
  const add = (name, ok, message) => checks.push({ name, ok, message });

  const missing = missingConfig(env);
  if (missing.length) {
    add("Cloudflare settings", false, "Missing in the Worker's Variables and Secrets: " + missing.join(", ") + ".");
    return { ok: false, checks, problems: checks.filter((c) => !c.ok).map((c) => c.message) };
  }
  add("Cloudflare settings", true, "All required settings are present.");

  if (origin) {
    add("This site is allowed", originAllowed(origin, env), originAllowed(origin, env) ? origin + " is allowed." : originProblem(origin));
  }

  // GitHub is only asked at most every 20 s, however often the editor checks.
  if (diagCache && Date.now() - diagCache.at < 20000) {
    const all = checks.concat(diagCache.checks);
    return { ok: all.every((c) => c.ok), checks: all, problems: all.filter((c) => !c.ok).map((c) => c.message) };
  }
  const gh_ = [];
  const addG = (name, ok, message) => gh_.push({ name, ok, message });

  try {
    const repoRes = await gh(env, repoPath(env));
    if (!repoRes.ok) {
      addG("GitHub token and repo", false, explainGitHub(env, repoRes.status, "opening the build repo"));
    } else {
      const repo = await repoRes.json();
      addG("GitHub token and repo", true, "Token works and " + repo.full_name + " is reachable" + (repo.private ? " (private)." : " (PUBLIC: consider making it private)."));
      if (repo.permissions && repo.permissions.push === false) {
        addG("Write access", false, "The token can read " + repo.full_name + " but cannot write. Give it 'Contents: Read and write'.");
      } else {
        // A real write test: create and delete an empty draft release.
        const t = await gh(env, repoPath(env) + "/releases", {
          method: "POST",
          body: JSON.stringify({ tag_name: "job-healthcheck", name: "job-healthcheck", draft: true, body: "{}" }),
        });
        if (t.ok) {
          const rel = await t.json();
          await gh(env, repoPath(env) + "/releases/" + rel.id, { method: "DELETE" }).catch(() => {});
          addG("Contents write permission", true, "The token can create and delete releases.");
        } else {
          addG("Contents write permission", false, explainGitHub(env, t.status, "creating a test release") + " (Contents: Read and write is required.)");
        }
      }
      const wf = await gh(env, repoPath(env) + "/actions/workflows/" + encodeURIComponent(env.WORKFLOW_FILE || "build.yml"));
      if (wf.ok) {
        addG("Build workflow", true, (env.WORKFLOW_FILE || "build.yml") + " is in the repo.");
        const runs = await gh(env, repoPath(env) + "/actions/runs?per_page=1");
        addG(
          "Actions permission",
          runs.ok,
          runs.ok ? "The token can use GitHub Actions." : explainGitHub(env, runs.status, "reading Actions") + " (Actions: Read and write is required.)"
        );
      } else {
        addG(
          "Build workflow",
          false,
          wf.status === 404
            ? (env.WORKFLOW_FILE || "build.yml") + " was not found in " + env.GITHUB_OWNER + "/" + env.GITHUB_REPO + ". Upload the file .github/workflows/build.yml to the repo (on the default branch)."
            : explainGitHub(env, wf.status, "looking for the build workflow")
        );
      }
      if (repo.default_branch && (env.GITHUB_REF || "main") !== repo.default_branch) {
        addG("Branch", false, "GITHUB_REF is '" + (env.GITHUB_REF || "main") + "' but the repo's default branch is '" + repo.default_branch + "'. Change GITHUB_REF to match.");
      }
    }
  } catch (err) {
    addG("GitHub reachable", false, "Could not reach GitHub from the Worker (" + (err && err.message || "network error") + ").");
  }
  diagCache = { at: Date.now(), checks: gh_ };
  const all = checks.concat(gh_);
  return { ok: all.every((c) => c.ok), checks: all, problems: all.filter((c) => !c.ok).map((c) => c.message) };
}

// ------------------------------------------------------------------- entry

async function route(request, env, ctx, cors) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method;

  if (path === "/" || path === "/api/healthz") {
    const missing = missingConfig(env);
    if (url.searchParams.get("deep") === "1") {
      return json(await diagnose(env, request), 200, cors);
    }
    return json({ ok: missing.length === 0, configured: missing.length === 0, missing }, 200, cors);
  }
  const missingNow = missingConfig(env);
  if (missingNow.length) {
    throw new HttpError(500, "The build service is not configured yet. Missing in Cloudflare: " + missingNow.join(", ") + ".");
  }

  if (path === "/api/v1/keys" && method === "POST") return handleKeys(request, env, cors);

  const isBuildRoute = path === "/api/v1/build" || path.startsWith("/api/v1/build/");
  if (!isBuildRoute) throw new HttpError(404, "Not found.");

  if (!(await keyIsValid(request.headers.get("X-Api-Key"), env))) {
    throw new HttpError(401, "Missing, wrong or expired API key.");
  }

  if (path === "/api/v1/build") {
    if (method !== "POST") throw new HttpError(405, "Use POST.");
    return handleCreateBuild(request, env, ctx, cors);
  }

  const m = /^\/api\/v1\/build\/([^/]+)(\/download|\/confirm-delivery)?$/.exec(path);
  if (!m) throw new HttpError(404, "Not found.");
  const id = m[1];
  const sub = m[2] || "";

  if (sub === "" && method === "GET") return handleStatus(env, id, cors);
  if (sub === "/download" && method === "GET") return handleDownload(env, id, cors);
  if (sub === "/confirm-delivery" && method === "POST") {
    await wipeJob(env, id, ctx);
    return new Response(null, { status: 204, headers: cors });
  }
  if (sub === "" && method === "DELETE") {
    await wipeJob(env, id, ctx);
    return new Response(null, { status: 204, headers: cors });
  }
  throw new HttpError(405, "Method not allowed.");
}

export default {
  async fetch(request, env, ctx) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    try {
      return await route(request, env, ctx, cors);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status >= 500) console.error("build bridge error:", err && err.message);
      return json({ error: err instanceof HttpError ? err.message : "Internal error." }, status, cors);
    }
  },

  /**
   * Cron sweeper (see wrangler.toml). Safety net that guarantees nothing is
   * left behind even if an editor vanished mid-build:
   *  - finished/failed jobs older than DONE_TTL_MIN minutes,
   *  - any job older than STALE_TTL_MIN minutes,
   *  - old completed workflow runs (their logs) are deleted too.
   */
  async scheduled(_event, env, ctx) {
    if (!(env.GITHUB_TOKEN && env.GITHUB_OWNER && env.GITHUB_REPO)) return;
    const doneMs = num(env, "DONE_TTL_MIN") * 60000;
    const staleMs = num(env, "STALE_TTL_MIN") * 60000;
    const now = Date.now();

    const jobs = await listJobReleases(env);
    for (const rel of jobs) {
      const age = now - Date.parse(rel.created_at);
      const idle = now - Date.parse(rel.updated_at || rel.created_at);
      const st = readBody(rel).status;
      const finished = st === "completed" || st === "failed";
      if (age > staleMs || (finished && idle > doneMs)) {
        await deleteRelease(env, rel.id).catch(() => {});
      }
    }

    const res = await gh(
      env,
      repoPath(env) + "/actions/workflows/" + encodeURIComponent(env.WORKFLOW_FILE || "build.yml") + "/runs?per_page=100"
    );
    if (res.ok) {
      const data = await res.json();
      for (const run of data.workflow_runs || []) {
        if (run.status === "completed" && now - Date.parse(run.updated_at) > doneMs) {
          ctx.waitUntil(deleteRun(env, run.id));
        }
      }
    }
  },
};

// exported for tests
export { cleanTitle, keyIsValid, issueKey, parseJobId, diagnose, originAllowed, resetDiagCache };
