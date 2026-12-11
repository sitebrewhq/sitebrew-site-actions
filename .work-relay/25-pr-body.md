## Summary
Raw static publish mode for native imports (companion to sitebrew-platform#977).

- Versioned marker `.sitebrew/raw-static.json` (`{"version":1,"mode":"raw-static"}`) selects raw mode in `build.yml` and cleanup; invalid/unknown/symlinked markers fail the job. Hugo sites unchanged.
- Raw mode publishes `static/` byte-for-byte (no Hugo, minify or npm).
- Uploader takes `Content-Type` from `.sitebrew/source-manifest.json` `items[].mime`, verifies `bytes`/`sha256`, and requires the manifest to equal the published inventory. Without a manifest, extension mapping applies.
- Promotion gate: `promote.yml` now also pushes the raw fixture to a standing `canary/promote-raw` branch (from `canary/promote`, no workflow edits) with a standing never-merged PR, waits on `/canary-status` for both exact SHAs, then fetches every manifest path from the PR preview host and requires SHA-256 and `Content-Type` to equal the manifest before `stable` moves. The hermetic `raw-gate` stays as a pre-check only.

## Tests
`npm test`: unit tests for marker validation, manifest MIME/mismatch/inventory, raw canary branch creation (real git), preview verification, and promote gate wiring.

## Remaining release dependencies (not yet proven)
- Repo variable `RAW_CANARY_SEGMENT` must be set (preview host segment); otherwise the verify step fails and `stable` does not move.
- First promotion proves that the minted canary token can create `canary/promote-raw` and open its PR without `workflows` permission, and the real preview `Content-Type`. If rejected, a one-time manual branch/PR setup is needed.
- No `SITE_ACTIONS_WORKFLOW_REFS`/infra change needed for these callers. Merge/release stays with the maintainer. Not claimed done until the first live promotion passes.
