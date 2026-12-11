#!/usr/bin/env node
/**
 * Raw static canary (issue #25): keep a standing `canary/promote-raw` branch
 * in `sitebrew-canary-site` that carries the raw fixture
 * (`fixtures/raw-canary`), and push a marker commit to it on every promotion
 * so its standing PR (never merged) is rebuilt by the REAL reusable
 * `build.yml@candidate`.
 *
 * The branch is created from `canary/promote` so it inherits that branch's
 * permanent `.github/workflows/build.yml` caller untouched — no `workflows`
 * permission is needed, only the `contents: write` `/canary-token` mints.
 * Only the fixture files are (re)written: `static/` is replaced wholesale
 * (the Hugo canary's own `static/` must not leak into the raw inventory) and
 * `.sitebrew/raw-static.json` + `.sitebrew/source-manifest.json` are synced.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function git(args, opts) {
  return execFileSync("git", args, { encoding: "utf8", ...opts }).trim();
}

const IDENT = ["-c", "user.name=sitebrew-site-actions promote", "-c", "user.email=actions@sitebrewhq.invalid"];

export function pushRawCanary({ dir, fixtureDir, candidateSha, branch = "canary/promote-raw", base = "canary/promote", run = git }) {
  const g = (args) => run(args, { cwd: dir });
  const remoteHas = run(["ls-remote", "--heads", "origin", branch], { cwd: dir }) !== "";
  g(["fetch", "origin", remoteHas ? branch : base]);
  g(["checkout", "-q", "-B", branch, `origin/${remoteHas ? branch : base}`]);

  rmSync(join(dir, "static"), { recursive: true, force: true });
  rmSync(join(dir, ".sitebrew"), { recursive: true, force: true });
  mkdirSync(join(dir, ".sitebrew"), { recursive: true });
  cpSync(join(fixtureDir, "static"), join(dir, "static"), { recursive: true });
  cpSync(join(fixtureDir, ".sitebrew"), join(dir, ".sitebrew"), { recursive: true });
  g(["add", "-A", "--", "static", ".sitebrew"]);
  if (g(["status", "--porcelain"]) !== "") {
    g([...IDENT, "commit", "-q", "-m", "canary: raw static fixture"]);
  }
  g([...IDENT, "commit", "--allow-empty", "-q", "-m", `promote: test raw sitebrew-site-actions@${candidateSha}`]);
  g(["push", "origin", `HEAD:${branch}`]);
  return g(["rev-parse", "HEAD"]);
}

async function main() {
  const { CANARY_DIR = "canary", CANDIDATE_SHA, RAW_CANARY_BRANCH = "canary/promote-raw", CANARY_BRANCH = "canary/promote" } =
    process.env;
  if (!CANDIDATE_SHA) throw new Error("missing required env var CANDIDATE_SHA");
  const fixtureDir = fileURLToPath(new URL("../fixtures/raw-canary", import.meta.url));
  if (!existsSync(fixtureDir)) throw new Error("fixtures/raw-canary missing");
  const sha = pushRawCanary({
    dir: CANARY_DIR,
    fixtureDir,
    candidateSha: CANDIDATE_SHA,
    branch: RAW_CANARY_BRANCH,
    base: CANARY_BRANCH,
  });
  if (process.env.GITHUB_OUTPUT) {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(process.env.GITHUB_OUTPUT, `sha=${sha}\n`);
  }
  console.log(`${RAW_CANARY_BRANCH} -> ${sha}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.stack ?? String(err));
    process.exit(1);
  });
}
