Moves the nine Blacksmith jobs (`build.yml`: build, deploy, cleanup-build, cleanup; `sitebrew.yml`: deploy, cleanup; `ci.yml`: test; `promote.yml`: raw-gate, promote) to `[self-hosted, linux, x64, railway]`.

- Each of them first installs Node.js 22.24.0 via a `curl` + `sha256sum -c` + `tar` `run:` step (same pin as sitebrew-site-bootstrap#22). No new `uses:` action.
- New `scripts/runner-labels.test.mjs` asserts every job uses the pool label and that the nine migrated jobs install pinned Node first.
- README runner notes updated. Job split is unchanged: site code (`hugo`, `npm ci`) still runs only in `build`/`cleanup-build`, which have no `id-token`; `deploy`/`cleanup` run no site code.

**State between sites on a persistent runner:** Node is installed per job into `$RUNNER_TEMP` (removed before install, cleared by the runner at job start), so a credentialed job never uses a Node binary left by an untrusted build. The credentialed jobs use neither `npm`, nor Hugo, nor the tool cache; they use only a fresh checkout (`actions/checkout` cleans the workspace) and the pinned Node. Evidence is by workflow inspection and the label test; it was not exercised on a live runner here.

**Verification:** the new test and the workflow tests pass locally. The local sandbox denies `listen` on 127.0.0.1, so the fixture-server tests (e.g. `sitebrew-api-call.test.mjs`) could not run locally; they are covered by this PR's `ci.yml` `test` job on the Railway runner.

**Not verified yet (post-merge):** AC4 object-list comparison and AC5 canary run on the Railway runner need the `promote.yml` run for the merge commit. Pool capacity (3 runners vs platform CI) is not assessed here.

Refs #32
