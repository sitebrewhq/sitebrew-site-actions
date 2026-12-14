#!/usr/bin/env node
/**
 * Real serving check for the raw canary (issue #25): fetch every manifest
 * path from the raw canary PR's preview host over HTTP and require
 * SHA-256(bytes) and Content-Type to equal the manifest. Runs before
 * `stable` moves. Host: RAW_PREVIEW_HOST_TEMPLATE with `{pr}` and `{segment}`.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const normMime = (v) => (v ?? "").toLowerCase().replace(/\s+/g, "");

export function previewHost({ template, pr, segment }) {
  if (!/^\d+$/.test(String(pr ?? ""))) throw new Error("RAW_PREVIEW_PR must be a PR number");
  if (!/^[a-z0-9-]+$/.test(segment ?? "")) {
    throw new Error("RAW_CANARY_SEGMENT (repo variable) is unset or invalid; a maintainer must set it to the canary site's preview host segment");
  }
  return template.replace("{pr}", String(pr)).replace("{segment}", segment);
}

export async function verifyRawPreview({
  host,
  manifest,
  pathRules,
  staticImport,
  fetchImpl = fetch,
  attempts = 6,
  intervalMs = 10000,
  sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const failures = [];
  for (const item of manifest.items) {
    let last;
    for (let i = 0; i < attempts; i++) {
      last = null;
      try {
        const res = await fetchImpl(`https://${host}/${item.path.split("/").map(encodeURIComponent).join("/")}`, {
          redirect: "manual",
          headers: { "user-agent": "sitebrew-site-actions-promote/raw-canary" },
        });
        if (!res.ok) last = `${item.path}: HTTP ${res.status}`;
        else {
          const sha = createHash("sha256").update(Buffer.from(await res.arrayBuffer())).digest("hex");
          const type = res.headers.get("content-type");
          if (sha !== item.sha256) last = `${item.path}: sha256 ${sha} != manifest ${item.sha256}`;
          else if (normMime(type) !== normMime(item.mime)) last = `${item.path}: content-type ${type} != manifest ${item.mime}`;
          else if (staticImport?.csp?.[`/${item.path}`] && res.headers.get("content-security-policy") !== staticImport.csp[`/${item.path}`]) {
            last = `${item.path}: content-security-policy does not match static-import artifact`;
          }
        }
      } catch (e) {
        last = `${item.path}: ${e.message}`;
      }
      if (!last) break;
      if (i < attempts - 1) await sleepImpl(intervalMs);
    }
    if (last) failures.push(last);
  }
  if (pathRules || staticImport) {
    const rule = pathRules?.rules?.find((rule) => rule.status === 301);
    const document = manifest.items.find((item) => /^text\/html(?:;|$)/i.test(item.mime) && staticImport?.csp?.[`/${item.path}`]);
    if (!rule || !document) throw new Error("raw canary fixtures require a 301 rule and an HTML document CSP");
    let last;
    for (let i = 0; i < attempts; i++) {
      try {
        const res = await fetchImpl(`https://${host}${rule.from}`, { redirect: "manual", headers: { "user-agent": "sitebrew-site-actions-promote/raw-canary" } });
        last = res.status === 301 && res.headers.get("location") === rule.to
          ? null : `${rule.from}: expected 301 + location ${rule.to}, got ${res.status} + ${res.headers.get("location")}`;
      } catch (error) { last = `${rule.from}: ${error.message}`; }
      if (!last) break;
      if (i < attempts - 1) await sleepImpl(intervalMs);
    }
    if (last) failures.push(last);
  }
  if (failures.length) throw new Error(`raw preview ${host} does not match manifest:\n${failures.join("\n")}`);
  return manifest.items.length;
}

async function main() {
  const { RAW_PREVIEW_PR, RAW_CANARY_SEGMENT, RAW_PREVIEW_HOST_TEMPLATE = "staging-pr-{pr}-{segment}.sitebrew.site" } = process.env;
  const host = previewHost({ template: RAW_PREVIEW_HOST_TEMPLATE, pr: RAW_PREVIEW_PR, segment: RAW_CANARY_SEGMENT });
  const manifest = JSON.parse(
    readFileSync(fileURLToPath(new URL("../fixtures/raw-canary/.sitebrew/source-manifest.json", import.meta.url)), "utf8"),
  );
  const artifact = (name) => JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/raw-canary/.sitebrew/${name}.json`, import.meta.url)), "utf8"));
  const n = await verifyRawPreview({ host, manifest, pathRules: artifact("replica-path-rules"), staticImport: artifact("static-import") });
  console.log(`verified ${n} files served from ${host} match the manifest`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.stack ?? String(err));
    process.exit(1);
  });
}
