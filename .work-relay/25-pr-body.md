Adds raw static publish mode to `build.yml` and the R2 uploader.

- `.sitebrew/raw-static.json` (regular file) selects raw mode: `static/` is copied to `public/` unchanged; Hugo, minify and npm steps are skipped in both `build` and `cleanup-build`. Symlinks in `static/` fail the job.
- Uploader (`RAW_STATIC=true`): `Content-Type` comes from `.sitebrew/source-manifest.json` `items[].mime`; each item's `bytes`/`sha256` is verified before any upload and a mismatch fails the job. No manifest → extension mapping. Non-raw sites are untouched.
- Cleanup file list in raw mode derives from the same staged tree.

**Assumption to confirm:** the issue doesn't name the marker file; I used `.sitebrew/raw-static.json` and `items[].path` (relative to `static/`) as the manifest path key. Adjust if #977 differs.

Tests: `npm test` (new `scripts/raw-static.test.mjs`). Canary run on a synthetic raw site, canary → `stable` promotion, and the `SITE_ACTIONS_WORKFLOW_REFS` update in the platform are not done here.
