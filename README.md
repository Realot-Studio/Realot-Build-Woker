# Realot build bridge (Cloudflare Worker)

Pre-filled for: Worker `realot-build-woker`, GitHub repo `Realot-Studio/Realot-Build-Woker`.
The editor also runs this check itself: the Export window shows a red "Setup problem" box with the fix.

Receives the game ZIP from the editor, hands it to GitHub Actions, and returns
the finished APK / Linux AppImage. No database, no storage bucket, no paid plan.
Do the GitHub repo setup first (see that package's README) so you have
the repo name and the token.

## Deploy (command line — recommended)

```
cd cloudflare-worker
npm install
npx wrangler login
```
1. Open `wrangler.toml` and edit `GITHUB_OWNER`, `GITHUB_REPO` and
   `ALLOWED_ORIGINS` (the exact address(es) where your editor is hosted, e.g.
   `https://my-editor.pages.dev`; add `http://localhost:5000` for local testing).
2. Set the two secrets (it prompts you to paste the value):
   ```
   npx wrangler secret put GITHUB_TOKEN          # the fine-grained token from GitHub
   npx wrangler secret put KEY_SIGNING_SECRET    # any long random text, e.g. from: openssl rand -hex 32
   ```
3. `npx wrangler deploy` — it prints your URL, like
   `https://realot-build-bridge.<you>.workers.dev`.
4. Open `<that URL>/api/healthz?deep=1` — this checks everything (your GitHub token, repo, write access, workflow file, allowed site) and lists any problem in plain English. You want `"ok":true`.

### Deploy without the command line
Cloudflare dashboard → Workers & Pages → Create → Worker → paste `src/index.js`
→ Deploy. Then Settings → Variables and Secrets: add the variables from
`wrangler.toml` as *Text*, `GITHUB_TOKEN` and `KEY_SIGNING_SECRET` as *Secret*.
Settings → Triggers → add a Cron Trigger `*/15 * * * *`.

## Connect the engine
In the engine, open `project/editor/state/ApkBuildConfig.js` and set
`APK_SERVICE_URL` to your Worker URL. Redeploy the editor. Leave `APK_API_KEY`
empty — the editor gets a short-lived key from the Worker by itself.

## What gets deleted, and when
| Thing | Deleted |
|---|---|
| uploaded game ZIP | by the workflow right after it unpacks it |
| APK / AppImage + the whole job | the moment the editor confirms it has the file |
| everything of a cancelled / failed / abandoned job | on cancel, or by the 15-minute sweeper |
| workflow run logs | with the job, and by the sweeper |

## Limits and safety
- Game ZIP up to `MAX_ZIP_MB` (default 90; free Workers cap uploads at 100 MB).
- `MAX_ACTIVE_JOBS` (default 4) builds at once, so nobody can burn all your minutes.
- Only sites in `ALLOWED_ORIGINS` can get keys. Optional per-IP limit is in `wrangler.toml`.
- Jobs are *draft* releases: visible only to people with write access to your repo.

## Tests
`npm test` runs the Worker against a fake GitHub (no network).

## Troubleshooting
- *"This site is not allowed"* → fix `ALLOWED_ORIGINS` (exact origin, no trailing slash).
- *"GitHub 404 … dispatches"* → wrong `GITHUB_REPO`/`GITHUB_REF`, or `build.yml` isn't on that branch.
- *"GitHub 403/401"* → token expired or missing Contents/Actions write permission.
- Build fails → open the repo's **Actions** tab for the full log.
