Path rules S3 (site-actions half of sitebrew-platform#963).

- `scripts/path-rules.mjs`: single validator/copier (port of the platform's semantic validation, canonical-bytes check). Pasted verbatim into the credential-free `build` job of `build.yml` and `sitebrew.yml` as "Install path rules artifact" (both modes; reads the git blob of the checkout commit, discards a built document); a test fails on drift.
- Commit + SHA-256 travel in `.path-rules-handoff.json` with the cache; the uploader re-verifies and re-validates in the deploy job.
- Upload order: content → rules → marker; missing artifact → generated empty document (distinct log line); cleanup inventory always lists the key.
- Raw staging no longer copies the rules file (only `static-import.json`); the canary fixture rules file is now canonical (trailing newline). Previously tolerated non-canonical documents / `nativeImport` are now rejected per AC3.
- README documents all of this.

Tests: `node --test` — new `path-rules*.test.mjs` (platform examples, real step script + real uploader + in-memory store in both workflows); existing tests updated for the new key/handoff. Locally `sitebrew-api-call.test.mjs` cannot bind a local port in the author sandbox (`listen EPERM`); those tests are unchanged and left to CI.

Not done locally: the `sitebrew.yml` build job runs in the builder image, so `node` and `git` must exist there (CI/canary will show it).
