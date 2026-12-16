# sitebrew-site-actions

Reusable GitHub Actions workflow that builds a Hugo site and publishes it to
Cloudflare R2 without ever holding a Cloudflare credential in the calling
repository. Part of ADR-0003 (`sitebrew-docs`, `adr/0003`) / design/0005 §8's
Actions-publish model.

## Usage

### Opt-in digest-pinned builder (4-02)

`builder-images.json` remains empty until the platform publishes an
owner-gated `builder-image.json` release. An owner copies that release's
`releaseTag` and `digest` into this committed map and exercises the new path
on the canary. Until then, validation refuses every builder with a clear
"platform has not published a builder image yet" error. Once a release is
recorded, a site can opt in by adding a
`sitebrew.yaml` at its root and changing only its own workflow call:

```yaml
# sitebrew.yaml (the digest must occur in builder-images.json)
schemaVersion: 1
builder:
  release: vX.Y.Z
build:
  npm: false
  minify: true
```

```yaml
# .github/workflows/build.yml in the site repository
name: build-and-deploy
on:
  push:
    branches: [main]
  pull_request:
    types: [opened, synchronize, reopened, closed]
permissions:
  contents: read
  id-token: write
  pull-requests: write
jobs:
  deploy:
    uses: sitebrewhq/sitebrew-site-actions/.github/workflows/sitebrew.yml@<reviewed-commit-sha>
```

The schema accepts either `builder.release` from the committed map or
`builder.image` as `ghcr.io/sitebrewhq/sitebrew-executor@sha256:<digest>`
recorded in that map. Only the two boolean build options above are accepted.
The validation job reads the matching revision of the map and validator; the
build job runs `hugo-real` in that digest-pinned image on a Railway runner and
has no OIDC permission. The publish job restores the build cache and uses
the same scoped OIDC upload, preview callback, and PR comment as the legacy
workflow. Sites still calling `build.yml` use its unchanged runner build path.

All jobs in this repository's workflows (`build.yml`, `sitebrew.yml`, `ci.yml`,
`promote.yml`) run on the self-hosted pool `[self-hosted, linux, x64, railway]`;
no Blacksmith or GitHub-hosted label remains (`scripts/runner-labels.test.mjs`).
The Railway image has no npm, so each job that needs Node.js first installs a
checksum-pinned Node.js in a `run:` step (no extra action).

For rollback, re-run an earlier successful publish run of this workflow.
The build summary records that SHA and the resolved image digest. A re-run
checks out the same source commit and resolves against the same reviewed
site-actions revision. Release mappings are append-only: never rewrite a tag
to a different digest.

The platform agent policy denies `.github/**` (including this workflow call),
`.git/**`, `.claude/**`, `config/**`, Hugo config, `package.json`, lockfiles,
`public/**`, and `.sitebrew/**` except notes for note jobs. For site changes
it permits only a schema-valid `sitebrew.yaml` using a recorded builder digest
and the approved options; the file cannot be deleted or moved. Only a human
with workflow access can opt a site in.

The site's selected-actions allowlist must include the pinned `sitebrew.yml`
call, `actions/checkout`, `actions/cache`, and `actions/github-script`.
PR-close cleanup builds its deletion list inside the recorded image, then
deletes those keys in a separate OIDC-enabled job.

**Release gate:** `@stable` is production for every existing site. This PR
does not advance it. Before merging changes that trigger `promote.yml`, the
owner must publish the platform's owner-gated `builder-image.json` release,
make GHCR readable by site runners, copy its `releaseTag` and `digest` into
this map, and validate the new workflow on the canary. This map is populated
only from that platform release. No production site workflow is edited here.

From a site repository's own `.github/workflows/build.yml`:

```yaml
name: build-and-deploy
on:
  push:
    branches: [main]

permissions:
  contents: read
  id-token: write
  pull-requests: write

jobs:
  deploy:
    uses: sitebrewhq/sitebrew-site-actions/.github/workflows/build.yml@<pinned-sha>
    # Optional — Hugo defaults to 0.161.0 (extended); pin only if a site
    # needs something else:
    # with:
    #   hugo-version: "0.161.0"
```

All three matter even for a push-only caller: `id-token: write` is required
by `deploy` on every run (it mints the OIDC token), and `pull-requests: write`
is required because `deploy` requests it unconditionally for its PR-comment
step — a called job's `permissions:` block can't request more than the
caller grants, regardless of that step's own runtime `if:` condition
(verified live 2026-09-01: omitting either produced a silent `startup_failure`
with no useful log, not a permission-denied error on the specific step).

The caller's own repository must have its **selected actions** allowlist
include this workflow *and* every action it calls internally (`actions/checkout`,
`peaceiris/actions-hugo`, `actions/cache`, `actions/github-script`,
`actions/upload-artifact`, `actions/download-artifact` — verified
live 2026-09-01 that GitHub's allowlist
gates actions used inside a called reusable workflow too, not just the
workflow file itself).

## How it authenticates

1. The `deploy` job requests a GitHub-issued OIDC identity token
   (`id-token: write`), naming the audience `sitebrew-actions-<stage>`.
2. It trades that token for a short-lived R2 upload credential at
   `POST <api-base-url>/v1/actions/upload-token` — `sitebrew-api` verifies the
   token against GitHub's own published keys, matches the calling repository
   against the site registry, and mints a credential scoped to exactly that
   run's R2 prefix (`sites/<siteId>/` for a push to `main`, the sibling
   `sites/pr-<n>--<siteId>/` for a pull-request preview).
3. `scripts/upload-to-r2.mjs` signs each file's `PUT` with that credential
   (hand-rolled AWS SigV4 — no npm dependency; see the script's own module
   doc for why not `aws4fetch` here specifically) and uploads it.

No Cloudflare secret is configured on this repository, the calling site
repository, or any org-wide setting.

## Pull-request previews

A `pull_request` run (`opened`/`synchronize`/`reopened`) builds and deploys
the same way as a push, but to the sibling R2 prefix above, and additionally:

- calls `POST <api-base-url>/v1/actions/deploy-callback` (same OIDC token) to
  record the preview hostname in `sitebrew-worker`'s `HOSTNAMES` KV — the read
  side production skips entirely, since `sitebrew-worker`'s `hostMetadata`
  resolves a production hostname without KV;
- comments the resulting `https://pr-<n>--<siteId>.<preview-domain>/` URL on
  the PR (updates its own prior comment on a later push, matching
  `sitebrew-site-pipeline`'s existing convention).

On `pull_request: closed`, a credential-free `cleanup-build` job rebuilds that
PR's last commit (`github.event.pull_request.head.sha`) and hands the resulting
file list to `cleanup` as an artifact retained for one day. Only paths are
uploaded, keeping artifact storage small and avoiding job-output and environment
string size limits. `actions/cache` is read-only on a closed PR's merge ref
(see the workflow comment and sitebrew-site-actions#20). A failed artifact
transfer or a missing list fails the job visibly; an empty list is valid.
The credentialed `cleanup` job deletes exactly those keys from R2
(`scripts/delete-from-r2.mjs`, `FILE_LIST`) — deliberately not a `ListObjectsV2`
call, since a preview's R2 content is always exactly its own last build output
and a list-then-delete flow would need a second, query-string SigV4 signing
path for no gain over rebuilding the same commit. It then calls
`DELETE <api-base-url>/v1/actions/deploy-callback` to remove the KV mapping.
For the opt-in workflow, `cleanup-build` uses the same recorded image digest
and build options as its publish build. The credentialed `cleanup` job only
restores that output and deletes its keys.

## Opt-in npm-based build tooling (e.g. Tailwind CSS)

`build` and `cleanup-build` each run `npm ci` before `hugo` whenever the site
repository has a `package-lock.json` (the file `npm ci` itself requires, not
just `package.json`) — a no-op, zero-cost step for a site that doesn't. This,
plus the default Hugo `0.161.0`, is what a site needs to use Hugo's `css.TailwindCSS` function
(https://gohugo.io/functions/css/tailwindcss/), useful in particular when
migrating a page from an original Tailwind-based site and wanting to reuse
its utility classes close to verbatim instead of hand-translating them into
bespoke CSS. Both of these are credential-free jobs by design (`contents:
read` only) — the `deploy`/`cleanup` jobs that hold `id-token: write` only
ever consume the already-built output (`deploy` restores `public/` from cache,
`cleanup` receives the file list as a job output), never run the site
repo's own code, so nothing a site's own `npm ci` run does can reach a live
R2 credential. To opt in, a site repo adds:

1. A `package.json` **and committed `package-lock.json`** with
   `tailwindcss`/`@tailwindcss/cli` as dependencies.
2. Nothing for the Hugo version: this workflow's `hugo-version` input
   defaults to `0.161.0` (bumped from `0.147.0` on 2026-10-08, `sitebrew-api`
   decision D14 in issue #288, verified against every real site in issue
   #311), which already satisfies `css.TailwindCSS`'s floor. A site that
   needs a different version can still pass `with: hugo-version: "<x.y.z>"`
   on its own `build.yml`'s call into this workflow — the override is
   honoured as-is. As of Hugo v0.161.0 the Tailwind *standalone binary* is
   no longer supported; the CLI must come from npm, which is exactly what
   the step above installs.
3. Its own `hugo.toml` additions (`build.buildStats`, the `hugo_stats.json`
   module mount, and `security.exec.allow`) and a `layouts/_partials/css.html`
   using `templates.Defer` — see Hugo's own docs page above for the exact
   snippet; this repo has no central `hugo.toml` to change it in, since that
   file lives in each site. One correction to the snippet as Hugo documents
   it: the `security.exec.allow` regex **must include `node`**, because Hugo
   ≥0.161 spawns `node` itself to run the Tailwind CLI (found in the
   `sitebrew-api` #299 theme prototype — the `^(go|npm|npx|tailwindcss)$`
   form fails the build):

   ```toml
   [security]
     [security.exec]
       allow = ['^(go|node|npm|npx|tailwindcss)$']
   ```

Agent-driven (`sitebrew-executor`) edits to a Tailwind-opted-in site: the
executor sandbox still denies `npm install`/`npx` at runtime by design, but
since executor v0.1.7 (2026-10-07) its image bakes in the `tailwindcss` CLI,
so a `hugo` preview build inside a `site_change` job no longer fails for lack
of the binary. The site's `security.exec.allow` above must match on both
sides, since the executor runs the same `hugo` build. History: issue #14.

## The `stable` tag and `promote.yml`

Site repos should reference this reusable workflow via
`@refs/tags/stable`, not a literal SHA of their own choosing (`sitebrew-site-bootstrap`'s
template does this for every new fork). `stable` only ever advances after
`.github/workflows/promote.yml` — triggered on every push to this repo's own
`main` — validates that exact commit against a dedicated, permanent,
non-customer site repo, `sitebrewhq/sitebrew-canary-site`. Its standing
`canary/promote` branch has a **permanent** `build.yml` (set up once, by
hand, the same one-time-manual shape as bootstrapping `stable` itself)
calling `uses: .../build.yml@candidate` — a fixed but moving tag this
workflow owns exclusively. Each promotion moves `candidate` to the commit
under test, then pushes an empty, audit-labelled commit to `canary/promote`
to force GitHub to re-run its standing PR (the real `pull_request` job
above, the real production code path — not a simulation), then polls that
marker commit's own workflow run and only then force-moves `stable`. See
`sitebrewhq/sitebrew-api`'s `design/0006-site-actions-stable-tag.md` for the
full design, including the race a concurrent push could otherwise cause and
how `promote.yml`'s `concurrency` block plus `scripts/wait-for-canary-run.mjs`'s
SHA-scoped poll close it. The poll reads GitHub's Actions API (workflow
runs), not the Checks API, specifically so it needs no App permission beyond
what `sitebrewapp` already has — see that script's own doc. `scripts/promote-canary-trigger.mjs`
covers the tag-move + marker-commit half (an earlier version rewrote
`canary/promote`'s `build.yml` on every promotion instead — abandoned
because it needed a `workflows` App permission nobody has granted, and the
executor-token mint's own guard forbids requesting it regardless).

When the canary run fails, the "Wait for canary" log prints the canary run URL
and one line per failed job/step (plus an `::error::` annotation naming the
first), as reported by `/v1/actions/canary-status`; look there for the failing
job and step, plus any `messages` the API returns for a failed entry. The
uploaders (`upload-to-r2.mjs`, `delete-from-r2.mjs`) emit their failure reason
as a single `::error title=upload-to-r2::…` / `title=delete-from-r2` annotation
(credentials and query strings redacted, at most 300 characters), which is where
those `messages` come from. Older API responses without these fields print nothing extra.

A broken `promote.yml` fails loudly and leaves `stable` untouched — the
fallback is the same manual repin every site repo used before this
mechanism existed.

## Testing

```
npm ci --ignore-scripts
npm test   # node --test scripts/*.test.mjs
```

`scripts/upload-to-r2.test.mjs` and `scripts/delete-from-r2.test.mjs` each
include a frozen-reference-signature test: the hand-rolled SigV4 signer's
output for a fixed request/date is checked against a signature independently
computed with the `aws4` npm package, so a regression fails a test rather
than only failing silently against a live R2 endpoint.

### Stale objects are removed on every deploy

A deploy leaves exactly the current build under its prefix (Hugo and raw static,
preview and production alike). After all content PUTs, `scripts/upload-to-r2.mjs`
lists the exact prefix returned by the API (ListObjectsV2 with the deploy
credential, never a previous run's file list) and deletes every object the
current build does not contain, so a file removed from the source stops being
served. Only the platform-owned `.sitebrew/` documents remain besides the
build: the purge never deletes a key under `.sitebrew/` and never lists or
deletes outside the prefix. If the credential cannot list, or a deletion
fails, the deployment fails before the rules document and completion marker are
written (the previous marker stays). A run that is not newer than the stored
marker (same `runId`/`runAttempt` comparison as the marker write) deletes
nothing.

### Serving proof marker

Both reusable publish workflows accept `build-marker: true` to place
`public/.sitebrew/build.json` in the uploaded site. In Hugo mode the input defaults
to `false`, preserving existing site output, including any site-owned file at
that path. Raw mode always generates and publishes the marker, regardless of
this input.

The generated marker contains `sourceCommit` (the workflow's checkout commit;
for pull requests, the merge commit rather than the PR head), `imageDigest`
(the validated pinned digest for `sitebrew.yml`, or `null` for legacy
`build.yml`), and positive decimal strings `runId` / `runAttempt` from
`GITHUB_RUN_ID` / `GITHUB_RUN_ATTEMPT`. The platform reads the marker through
the site's public hostname after observing Actions success; the marker must
match before the change becomes published. The deploy job generates it from
workflow values after restoring the build output, then verifies its bytes
before and during upload. Site build processes run in a separate job and cannot
rewrite the marker on the deploy runner. PR-close cleanup includes the marker
key when generated, before hashing and uploading the final deletion list for
SHA-256 verification.

The marker is uploaded last using conditional writes and a lexicographic
`(runId, runAttempt)` comparison (run ID first). This is a **best-effort
tiebreak relying on an undocumented provider assumption** that numeric run IDs
follow run creation order. [GitHub's variables documentation](https://docs.github.com/en/actions/reference/workflows-and-actions/variables)
documents `GITHUB_RUN_ID` only as unique within a repository, not as monotonic.
`GITHUB_RUN_NUMBER` increases only per workflow and reflects run creation order,
not revision order; it is not used by this comparison. A candidate with an equal
or lower tuple preserves the existing ordered marker, so re-running an older
run no longer overwrites a marker with a higher run ID. For rollback, create a
**new run for the intended revision**, using the platform's rollback flow;
re-running the old run is not a rollback mechanism. A new run still does not
guarantee marker publication or whole-site consistency. The marker is read
uncompressed, and a weak ETag (`W/"…"`) is sent to `If-Match` in its strong form,
because R2 compares `If-Match` strongly.

**Marker order is not evidence that the marker holds the newest revision.**
Revision evidence requires `marker.sourceCommit` to equal the merge/checkout
commit from GitHub run metadata for an exact run/attempt, terminal state of
all runs that can write the prefix, and the operator's own HTTP byte comparison
of the served content against the intended output. Conditional writes protect
only the completion marker: an older run can overwrite shared-prefix content
before its marker is skipped, so a retained marker alone does not prove a
consistent site snapshot.

### Path rules artifact (`.sitebrew/replica-path-rules.json`)

Both modes (Hugo and raw static) transfer this file the same way, with one
copier and one validator (`scripts/path-rules.mjs`, a port of the platform's
`normalizeRedirectRules`/`serializeRedirectRules`; no platform code is imported).

- **Transfer.** In the credential-free `build` job, after the build, the step
  "Install path rules artifact" reads the file as a regular git blob of the
  checkout commit (not the working tree), validates it and installs the bytes at
  `public/.sitebrew/replica-path-rules.json`, discarding anything the site build
  wrote there. Nothing else from `.sitebrew/` is copied. The source commit and
  the SHA-256 of the installed document travel in `.path-rules-handoff.json`,
  cached next to `public/`. The step's code is `scripts/path-rules.mjs` pasted
  verbatim (a test fails on drift).
- **Validation.** Regular file (no symlink, also not via a symlinked `.sitebrew`),
  at most 64 KiB + envelope, exactly the keys `version` (1) and `rules`, rules
  valid per the platform (paths, statuses, no duplicates/chains/cycles), and the
  stored bytes equal `{"version":1,"rules":<serialize(normalize(rules))>}\n`.
  The credentialed `deploy` job recomputes the commit and SHA-256 against the
  handoff and validates the restored document again with this repository's
  `scripts/upload-to-r2.mjs` only; any mismatch fails the deployment.
- **Order.** Every content PUT completes, then the stale-object purge (below),
  then `sites/<prefix>/.sitebrew/replica-path-rules.json`, then the completion
  marker `.sitebrew/build.json`. A failed content upload or purge leaves both
  untouched.
- **Fallback.** A commit without the artifact deploys the generated empty
  document `{"version":1,"rules":[]}\n` in the same position, replacing a stale
  one; the log says `generated empty document`, whereas a committed empty
  document logs `committed-empty document`. A malformed artifact, a transfer or a
  cache failure fails the deployment and never falls back to empty.
- **Cleanup.** The preview cleanup list always includes the key.

### Raw static mode (native imports)

**Marker contract (defined here; sitebrew-platform#977 must match it).** A
site repo selects raw mode by committing `.sitebrew/raw-static.json` containing
exactly the JSON object `{"version":1,"mode":"raw-static"}` (key order and
whitespace are free; no other keys). Absent marker → Hugo, unchanged. A present
marker that is a symlink (or under a symlinked `.sitebrew`), not a regular
file, invalid JSON, or has an unknown `version`/`mode` or extra keys **fails
the job**; it never falls back to Hugo.

In raw mode `static/` is published byte-for-byte: no Hugo, no minify, no
`npm ci`/`npm run`. `static/` must exist, contain no symlinks and no `.sitebrew`.

If `.sitebrew/source-manifest.json` is present, the uploader sets each file's
`Content-Type` from `items[].mime` and fails the job, before any upload,
unless each listed file's `bytes` and `sha256` match. The manifest is the
inventory: the published files (except the platform's own `.sitebrew/*`) must
equal the listed paths exactly; an unlisted file fails the job. Without a
manifest the extension mapping applies.

The internal manifest (source origin, full inventory) is verified but **not
uploaded** to R2 and is not in the cleanup list. Raw mode always publishes
`/.sitebrew/build.json`. If present, the root metadata artifacts
`.sitebrew/replica-path-rules.json` (see above) and `.sitebrew/static-import.json` are
validated and copied byte-for-byte to the corresponding public `/.sitebrew/`
paths; other source `.sitebrew` files are not published. These two artifacts
are public metadata and must not contain secrets. The PR-close cleanup list
includes the public artifacts and generated marker from the same raw tree.

**Release status.** `promote.yml` gates `stable` on two things:

1. `raw-gate`, a fast hermetic pre-check (`scripts/raw-canary-check.mjs`) of
   `fixtures/raw-canary` (marker, manifest, `.ico` vendor MIME, binary,
   unminified HTML). It performs no real build, deploy or HTTP fetch.
2. A real raw canary: after `candidate` moves, `scripts/promote-raw-canary.mjs`
   pushes the fixture plus a marker commit to `sitebrew-canary-site`'s standing
   `canary/promote-raw` branch (created from `canary/promote`, so it inherits
   the permanent `build.yml@candidate` caller; no `.github/workflows` edit, no
   `workflows` permission). Its standing PR is never merged. `promote.yml` waits
   via `/canary-status` for **both** exact SHAs, then
   `scripts/verify-raw-preview.mjs` fetches every manifest path from the PR
   preview host (`staging-pr-<N>-<segment>.sitebrew.site`) and requires
   SHA-256 and `Content-Type` to equal the manifest (group a, always blocking).
   It also checks the fixture's exact CSP header and redirect status/Location from
   the public metadata artifacts (group b, see below). The live canary CSP fixture
   is test-only and is not a site configuration. Only then does `stable` move.

**Path-rule/CSP check modes.** Group (b) is controlled by the repository variable
`RAW_CANARY_RULES_CHECK`. Default (unset or any value other than `enforce`) is
**report-only**: the check still runs, failures are printed as `::warning::`
annotations naming each failed check, the step succeeds and the log states the
mode. With `RAW_CANARY_RULES_CHECK=enforce` a group (b) failure fails the step
and `stable` stays put. The default is report-only because the platform does not
yet serve them on the canary preview: the serving Worker applies path rules only
to sites in `PATH_RULES_SITE_IDS(_STAGING)` (the canary site is not enrolled), it
has no reader for `.sitebrew/static-import.json` so no CSP header is set, and
`staging-pr-*.sitebrew.site` is answered by the production serving Worker, so both
need a production platform release. A maintainer sets
`RAW_CANARY_RULES_CHECK=enforce` once the platform serves both on the canary preview.

Remaining one-time prerequisites (not verifiable from this repo): the repo
variable `RAW_CANARY_SEGMENT` (the canary site's preview-host segment) must be
set, or the verify step fails and `stable` stays put; and the minted
`/canary-token` must be able to create `canary/promote-raw` and open its PR on
first run (first run is the proof; if GitHub rejects the push, create the
branch/PR once by hand). Existing `@stable` callers' OIDC trust is unchanged.
