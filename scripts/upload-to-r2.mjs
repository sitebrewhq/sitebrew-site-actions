#!/usr/bin/env node
/**
 * Upload a built Hugo site (`SITE_DIR`) to Cloudflare R2's S3-compatible API,
 * signed with the short-lived credential triple `sitebrew-api`'s
 * `POST /v1/actions/upload-token` minted for this run
 * (`accessKeyId`/`secretAccessKey`/`sessionToken`, scoped to `R2_PREFIX`
 * alone). Zero npm dependencies on purpose: this script runs inside
 * `<site-actions>`'s own reusable workflow, the one place in the whole
 * publish path a customer-repo-triggered run executes code with a live
 * write credential — adding a package here would be a new supply-chain
 * surface for exactly the step ADR-0003 §8's job split exists to keep
 * narrow. AWS SigV4 for a plain object PUT is a self-contained ~100 lines
 * against Node's own `crypto`; see AWS's documented algorithm
 * (docs.aws.amazon.com/general/latest/gr/sigv4-signing-examples.html) —
 * `sitebrew-executor`'s `r2-upload.mjs` reaches for `aws4fetch` instead, but
 * that script runs in a container Anthropic already trusts with far more,
 * not once per push from a workflow a customer's own commits can reach.
 */

import { createHash, createHmac } from "node:crypto";
import { errorAnnotation } from "./error-annotation.mjs";
import { lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import { retryingFetch } from "./retry-fetch.mjs";
import { PATH_RULES_ARTIFACT, resolveRulesForDeploy } from "./path-rules.mjs";

const REGION = "auto";
const SERVICE = "s3";
const BUILD_MARKER = ".sitebrew/build.json";

// SHA/digest are identities, not ordered revisions. Comparing (runId, runAttempt)
// is a best-effort tiebreak: numeric run-ID chronology is an undocumented provider
// assumption. GitHub documents GITHUB_RUN_ID as repository-unique, not monotonic;
// GITHUB_RUN_NUMBER increases only per workflow, in creation order, not revision
// order (https://docs.github.com/en/actions/reference/workflows-and-actions/variables).
// Marker order is not evidence of the newest revision. Revision evidence requires
// marker.sourceCommit to equal the merge/checkout commit from GitHub metadata for
// an exact run/attempt, terminal states for all runs able to write the prefix,
// and an independent HTTP byte comparison of the served content.
// Keep decimal strings (BigInt comparison) to avoid Number precision loss.
function runOrder(marker) {
  if (!/^[1-9][0-9]*$/.test(marker.runId ?? "") || !/^[1-9][0-9]*$/.test(marker.runAttempt ?? "")) {
    throw new Error("build marker requires positive decimal runId and runAttempt");
  }
  return [BigInt(marker.runId), BigInt(marker.runAttempt)];
}

function compareRuns(a, b) {
  const left = runOrder(a), right = runOrder(b);
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

export function expectedBuildMarker({ sourceCommit, imageDigest = null, runId, runAttempt }) {
  if (!/^[0-9a-f]{40}$/i.test(sourceCommit ?? "")) throw new Error("invalid source SHA");
  if (imageDigest !== null && !/^sha256:[0-9a-f]{64}$/i.test(imageDigest)) {
    throw new Error("invalid image digest");
  }
  if (runId !== undefined || runAttempt !== undefined) runOrder({ runId, runAttempt });
  return Buffer.from(JSON.stringify({
    ...(runId === undefined ? {} : { runId, runAttempt }),
    sourceCommit: sourceCommit.toLowerCase(),
    imageDigest: imageDigest?.toLowerCase() ?? null,
  }) + "\n");
}

/** Replace the marker after the untrusted build output is restored. */
export async function writeBuildMarker(directory, marker) {
  const markerDirectory = join(directory, ".sitebrew");
  const existing = await lstat(markerDirectory).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing && !existing.isDirectory()) await rm(markerDirectory, { recursive: true, force: true });
  await mkdir(markerDirectory, { recursive: true });
  const markerPath = join(directory, BUILD_MARKER);
  await rm(markerPath, { recursive: true, force: true });
  await writeFile(markerPath, marker);
}

/** `sitebrew-worker`'s own `guessType` (`src/index.js`) — kept identical on purpose. */
const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".xml": "application/xml",
  ".txt": "text/plain; charset=utf-8",
  ".pdf": "application/pdf",
  ".webmanifest": "application/manifest+json",
};

export function contentTypeFor(path) {
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

const SOURCE_MANIFEST = ".sitebrew/source-manifest.json";

/**
 * Parse and validate `.sitebrew/source-manifest.json` (items[].path/mime/bytes/sha256).
 * Returns a Map of relative path -> item. Throws on any malformed entry.
 */
export function parseSourceManifest(raw) {
  let doc;
  try {
    doc = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new Error("source manifest is not valid JSON");
  }
  if (!doc || !Array.isArray(doc.items)) throw new Error("source manifest has no items array");
  const items = new Map();
  for (const item of doc.items) {
    const { path, mime, bytes, sha256 } = item ?? {};
    if (typeof path !== "string" || !path || path.startsWith("/") || path.split("/").some((s) => s === ".." || s === "." || s === "")) {
      throw new Error(`source manifest has an invalid path: ${JSON.stringify(path)}`);
    }
    if (typeof mime !== "string" || !mime || /[\r\n]/.test(mime)) throw new Error(`source manifest has an invalid mime for ${path}`);
    if (bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes < 0)) throw new Error(`source manifest has an invalid bytes for ${path}`);
    if (sha256 !== undefined && (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(sha256))) throw new Error(`source manifest has an invalid sha256 for ${path}`);
    if (items.has(path)) throw new Error(`source manifest lists ${path} twice`);
    items.set(path, { mime });
  }
  return items;
}

const MIME_OVERRIDE_DIR = ".sitebrew/mime/";

/** Read `.sitebrew/mime/<path>` override files from the listed files. Returns Map of site path -> MIME. */
export async function readMimeOverrides(directory, files) {
  const overrides = new Map();
  for (const file of files) {
    if (!file.startsWith(MIME_OVERRIDE_DIR)) continue;
    const path = file.slice(MIME_OVERRIDE_DIR.length);
    if (!path || path.split("/").some((s) => s === ".." || s === "." || s === "")) {
      throw new Error(`invalid MIME override ${file}: path escapes the repository`);
    }
    const raw = (await readFile(join(directory, file))).toString("utf8").replace(/\r?\n$/, "");
    if (!raw.trim() || /[\r\n]/.test(raw)) throw new Error(`invalid MIME override ${file}: content must be one non-empty line`);
    overrides.set(path, raw.trim());
  }
  return overrides;
}

export async function listFiles(directory) {
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) files.push(...(await walk(full)));
      else if (entry.isFile()) files.push(relative(directory, full));
    }
    return files;
  }
  return (await walk(directory)).sort();
}

function hexHash(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function hmac(key, value) {
  return createHmac("sha256", key).update(value, "utf8").digest();
}

function signingKey({ secretAccessKey, dateStamp, region, service }) {
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, "aws4_request");
}

/** Percent-encode one path segment per SigV4's stricter rules — RFC 3986 unreserved set plus `~`, not encoding `/`. */
function encodeUriSegment(segment) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeUriPath(path) {
  return path.split("/").map(encodeUriSegment).join("/");
}

function canonicalQueryString(query) {
  return Object.keys(query).sort()
    .map((name) => `${encodeUriSegment(name)}=${encodeUriSegment(String(query[name]))}`).join("&");
}

/**
 * The canonical-request / string-to-sign / derived-key steps AWS documents,
 * applied to one fixed PUT — factored out from `putObject` so a test can
 * pin `now` and check the resulting `authorization` header against a frozen
 * reference value, instead of only checking the request went out.
 *
 * `url`'s path must already be percent-encoded via `encodeUriPath` (as
 * `uploadDirectoryToR2` does when building it) — `new URL()` below auto-
 * encodes non-ASCII bytes to `%XX` on its own, so `pathname` comes back
 * already escaped once; running `encodeUriPath` on it again here would
 * escape that literal `%`, producing a canonical-request path that
 * disagrees with the one `fetch` actually puts on the wire and breaking
 * the signature for any key outside plain ASCII.
 */
export function signPutRequest({ url, body, contentType, accessKeyId, secretAccessKey, sessionToken, now = new Date(), method = "PUT", conditions = {}, query = {}, extraHeaders = {} }) {
  const { hostname, pathname } = new URL(url);
  const canonicalQuery = canonicalQueryString(query);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = hexHash(body);

  const headers = {
    ...conditions,
    ...extraHeaders,
    host: hostname,
    "content-length": String(body.length),
    "content-type": contentType,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    ...(sessionToken ? { "x-amz-security-token": sessionToken } : {}),
  };
  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames.map((h) => `${h}:${headers[h]}\n`).join("");
  const signedHeaders = signedHeaderNames.join(";");

  const canonicalRequest = [
    method,
    pathname,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${REGION}/${SERVICE}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    hexHash(Buffer.from(canonicalRequest, "utf8")),
  ].join("\n");

  const key = signingKey({ secretAccessKey, dateStamp, region: REGION, service: SERVICE });
  const signature = createHmac("sha256", key).update(stringToSign, "utf8").digest("hex");

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return { headers: { ...headers, authorization } };
}

async function s3Request({ fetchImpl, method = "PUT", ...options }) {
  const { headers } = signPutRequest({ ...options, method });
  return fetchImpl(options.url, { method, ...(method === "PUT" ? { body: options.body } : {}), headers });
}

function xmlUnescape(text) {
  return text.replace(/&(lt|gt|quot|apos|amp|#x[0-9a-fA-F]+|#[0-9]+);/g, (_, e) => {
    if (e === "lt") return "<";
    if (e === "gt") return ">";
    if (e === "quot") return '"';
    if (e === "apos") return "'";
    if (e === "amp") return "&";
    return String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
  });
}

/** List every key under exactly `prefix` (ListObjectsV2, all pages) with the deploy credential. */
async function listPrefix({ endpoint, bucket, prefix, fetchImpl, ...credential }) {
  const keys = [];
  let token;
  do {
    const query = { "list-type": "2", prefix, ...(token ? { "continuation-token": token } : {}) };
    const url = `${endpoint}/${bucket}?${canonicalQueryString(query)}`;
    const response = await s3Request({ url, query, method: "GET", body: Buffer.alloc(0), fetchImpl, ...credential });
    if (!response.ok) {
      throw new Error(`listing ${prefix} to remove stale objects answered ${response.status}; the deploy credential must be able to list its prefix`);
    }
    const xml = await response.text();
    for (const match of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) keys.push(xmlUnescape(match[1]));
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
      ? xmlUnescape(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] ?? "")
      : undefined;
    if (token === "") throw new Error(`listing ${prefix} was truncated without a continuation token`);
  } while (token);
  return keys;
}

/**
 * Delete objects under `prefix` that the current build does not contain.
 * Never touches `.sitebrew/` keys or anything outside `prefix`. A run older
 * than the stored marker deletes nothing (same comparison as the marker write).
 */
async function purgeStale({ endpoint, bucket, prefix, keep, candidate, log, fetchImpl, ...credential }) {
  if (candidate) {
    const markerUrl = `${endpoint}/${bucket}/${encodeUriPath(`${prefix}${BUILD_MARKER}`)}`;
    const current = await s3Request({ url: markerUrl, method: "GET", body: Buffer.alloc(0), extraHeaders: IDENTITY_ENCODING, fetchImpl, ...credential });
    if (current.ok) {
      const existing = JSON.parse(await current.text());
      if ((existing.runId !== undefined || existing.runAttempt !== undefined) && compareRuns(candidate, existing) <= 0) {
        log("stale-object purge skipped: a same or newer run already completed");
        return 0;
      }
    } else if (current.status !== 404) {
      throw new Error(`reading build marker answered ${current.status}`);
    }
  }
  const stale = (await listPrefix({ endpoint, bucket, prefix, fetchImpl, ...credential }))
    .filter((key) => key.startsWith(prefix) && !key.startsWith(`${prefix}.sitebrew/`) && !keep.has(key));
  await runWithConcurrency(stale, UPLOAD_CONCURRENCY, async (key) => {
    const response = await s3Request({
      url: `${endpoint}/${bucket}/${encodeUriPath(key)}`, method: "DELETE", body: Buffer.alloc(0),
      contentType: "application/octet-stream", fetchImpl, ...credential,
    });
    if (!response.ok && response.status !== 404) {
      throw new Error(`deleting stale ${key} answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
    }
    log(`deleted stale ${key}`);
  });
  return stale.length;
}

/** Ask for an uncompressed marker so the ETag is not weakened in transit. */
const IDENTITY_ENCODING = { "accept-encoding": "identity" };

/** R2 compares If-Match strongly: drop a weak prefix; anything but a quoted string is rejected. */
export function strongEtag(etag) {
  const value = etag?.startsWith("W/") ? etag.slice(2) : etag;
  return typeof value === "string" && /^"[^"]*"$/.test(value) ? value : null;
}

/** CAS is retried only after re-reading and comparing the winning run. */
async function publishMarker({ body, ordered, log, ...request }) {
  const candidate = ordered ? JSON.parse(body) : null;
  let rejected; // ETag of the last read whose write answered 412
  for (let attempt = 0; attempt < 16; attempt++) {
    const current = await s3Request({ ...request, method: "GET", body: Buffer.alloc(0), extraHeaders: IDENTITY_ENCODING });
    let conditions, received = null;
    if (current.status === 404) conditions = { "if-none-match": "*" };
    else {
      if (!current.ok) throw new Error(`reading build marker answered ${current.status}`);
      received = current.headers.get("etag");
      const etag = strongEtag(received);
      if (!etag) throw new Error("build marker read has no ETag; refusing unconditional write");
      if (candidate) {
        const existing = JSON.parse(await current.text());
        // Pre-ordering markers contain only sourceCommit/imageDigest. Permit
        // migration once; partially present or malformed ordering fails closed.
        if (existing.runId !== undefined || existing.runAttempt !== undefined) {
          if (compareRuns(candidate, existing) <= 0) {
            log("build marker superseded: same or newer completed run kept; skipping marker (success)");
            return false;
          }
        }
      }
      conditions = { "if-match": etag };
    }
    const response = await s3Request({ ...request, body, conditions });
    if (response.status === 412) {
      const sent = conditions["if-match"];
      log(sent === undefined
        ? "build marker write answered 412; condition sent: if-none-match: *"
        : `build marker write answered 412; condition sent: if-match, ETag received: ${received}, ETag sent: ${sent}`);
      if (sent !== undefined && rejected === sent) {
        throw new Error(`build marker precondition rejected for an unchanged object (ETag ${sent} read twice, both writes answered 412); not retrying`);
      }
      rejected = sent;
      log("build marker CAS lost race (412); re-reading completed run before retry");
      continue;
    }
    if (!response.ok) throw new Error(`uploading build marker answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
    log("uploaded completion marker last");
    return true;
  }
  throw new Error("build marker CAS contention exceeded retry limit");
}

/**
 * How many PUTs run at once. Each one is a full SigV4 round-trip to R2, so a
 * plain `for...of` with `await` inside (the previous shape) serialized every
 * file behind the one before it — fine for a handful of files, the whole
 * runtime for a few hundred. No npm dependency for this (see module doc):
 * a fixed-size pool of workers pulling from a shared index is ~10 lines.
 */
const UPLOAD_CONCURRENCY = 8;

/** Await every worker, including on failure, before considering completion. */
async function runWithConcurrency(items, limit, worker) {
  let next = 0;
  async function runNext() {
    while (next < items.length) {
      const index = next++;
      await worker(items[index]);
    }
  }
  const results = await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, runNext));
  const failed = results.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
}

/** Upload every file under `directory` to `<prefix><relativePath>` in `bucket`. */
export async function uploadDirectoryToR2({
  directory,
  accountId,
  bucket,
  prefix,
  accessKeyId,
  secretAccessKey,
  sessionToken,
  expectedMarker,
  rawStatic = false,
  pathRules,
  fetchImpl: rawFetch = fetch,
  log = console.log,
  sleep,
  retry = {},
}) {
  const fetchImpl = retryingFetch(rawFetch, { sleep, log, ...retry });
  const endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  const files = await listFiles(directory);

  if (expectedMarker) {
    if (!files.includes(BUILD_MARKER) || !(await readFile(join(directory, BUILD_MARKER))).equals(expectedMarker)) {
      throw new Error("build marker does not match workflow values");
    }
  }

  // Raw static mode: the manifest (when present) is only a source of MIME
  // types; unlisted files, missing files and byte/hash differences are fine.
  let manifest = null;
  if (rawStatic && files.includes(SOURCE_MANIFEST)) {
    manifest = parseSourceManifest(await readFile(join(directory, SOURCE_MANIFEST)));
  }

  const overrides = rawStatic ? await readMimeOverrides(directory, files) : new Map();

  // Raw mode: the internal manifest (source origin + full inventory) is only
  // verified, never published.
  // Only these platform artifacts are public in raw mode. The inventory
  // exception above remains limited to .sitebrew/; static content stays strict.
  const publicArtifacts = new Set([BUILD_MARKER, ".sitebrew/replica-path-rules.json", ".sitebrew/static-import.json"]);
  // With `pathRules` the rules document is validated up front, kept out of the
  // content batch and written after it (and before the marker).
  const rules = pathRules ? resolveRulesForDeploy({ siteDir: directory, ...pathRules }) : null;
  const candidate = expectedMarker && JSON.parse(expectedMarker).runId !== undefined ? JSON.parse(expectedMarker) : null;
  // Order guard: an older run must not put old files over a newer completed
  // deploy, so skip every write when the stored marker is same or newer.
  if (candidate) {
    const current = await s3Request({
      url: `${endpoint}/${bucket}/${encodeUriPath(`${prefix}${BUILD_MARKER}`)}`, method: "GET", body: Buffer.alloc(0),
      extraHeaders: IDENTITY_ENCODING, fetchImpl, accessKeyId, secretAccessKey, sessionToken,
    });
    if (current.ok) {
      const existing = JSON.parse(await current.text());
      if ((existing.runId !== undefined || existing.runAttempt !== undefined) && compareRuns(candidate, existing) <= 0) {
        log("deploy skipped: a same or newer run already completed; live content kept (success)");
        return { uploaded: 0 };
      }
    } else if (current.status !== 404) {
      throw new Error(`reading build marker answered ${current.status}`);
    }
  }
  const toUpload = (rawStatic ? files.filter((f) => !f.startsWith(".sitebrew/") || publicArtifacts.has(f)) : files)
    .filter((f) => !f.startsWith(MIME_OVERRIDE_DIR))
    .filter((f) => !rules || f !== PATH_RULES_ARTIFACT);
  await runWithConcurrency(toUpload.filter((path) => path !== BUILD_MARKER), UPLOAD_CONCURRENCY, async (path) => {
    const body = await readFile(join(directory, path));
    const key = `${prefix}${path}`;
    const url = `${endpoint}/${bucket}/${encodeUriPath(key)}`;
    const response = await s3Request({
      url,
      body,
      contentType: overrides.get(path) ?? manifest?.get(path)?.mime ?? contentTypeFor(path),
      accessKeyId,
      secretAccessKey,
      sessionToken,
      fetchImpl,
    });
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`uploading ${key} answered ${response.status}: ${detail.slice(0, 300)}`);
    }
    log(`uploaded ${key}`);
  });

  // Deletions come after every content PUT and before the rules document and
  // marker, so a failed purge fails the deployment with the old marker intact.
  await purgeStale({
    endpoint, bucket, prefix, log, fetchImpl, accessKeyId, secretAccessKey, sessionToken,
    keep: new Set(toUpload.map((path) => `${prefix}${path}`)),
    candidate,
  });

  if (rules) {
    const key = `${prefix}${PATH_RULES_ARTIFACT}`;
    const response = await s3Request({
      url: `${endpoint}/${bucket}/${encodeUriPath(key)}`, body: rules.bytes, contentType: contentTypeFor(PATH_RULES_ARTIFACT),
      accessKeyId, secretAccessKey, sessionToken, fetchImpl,
    });
    if (!response.ok) throw new Error(`uploading ${key} answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
    log(rules.source === "generated-empty"
      ? `uploaded ${key} (generated empty document: the commit has no path-rules artifact)`
      : `uploaded ${key} (${rules.source} document, sha256 ${rules.sha256})`);
  }

  let markerUploaded = false;
  if (toUpload.includes(BUILD_MARKER)) {
    const body = await readFile(join(directory, BUILD_MARKER));
    if (expectedMarker && !body.equals(expectedMarker)) throw new Error("build marker changed before upload");
    markerUploaded = await publishMarker({
      url: `${endpoint}/${bucket}/${encodeUriPath(`${prefix}${BUILD_MARKER}`)}`,
      body, ordered: expectedMarker && JSON.parse(expectedMarker).runId !== undefined,
      contentType: contentTypeFor(BUILD_MARKER), accessKeyId, secretAccessKey, sessionToken, fetchImpl, log,
    });
  }
  return { uploaded: toUpload.filter((path) => path !== BUILD_MARKER).length + Number(Boolean(rules)) + Number(markerUploaded) };
}

async function main() {
  const {
    R2_ACCOUNT_ID,
    R2_BUCKET,
    R2_PREFIX,
    R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY,
    R2_SESSION_TOKEN,
    BUILD_MARKER_ENABLED,
    RAW_STATIC,
    EXPECTED_SOURCE_COMMIT,
    EXPECTED_IMAGE_DIGEST,
    PATH_RULES_HANDOFF,
    GITHUB_RUN_ID,
    GITHUB_RUN_ATTEMPT,
    SITE_DIR = "public",
  } = process.env;

  for (const [name, value] of Object.entries({
    R2_ACCOUNT_ID,
    R2_BUCKET,
    R2_PREFIX,
    R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY,
    R2_SESSION_TOKEN,
  })) {
    if (!value) throw new Error(`missing required env var ${name}`);
  }

  let marker;
  if (BUILD_MARKER_ENABLED === "true" || RAW_STATIC === "true") {
    runOrder({ runId: GITHUB_RUN_ID, runAttempt: GITHUB_RUN_ATTEMPT });
    marker = expectedBuildMarker({
      sourceCommit: EXPECTED_SOURCE_COMMIT,
      runId: GITHUB_RUN_ID,
      runAttempt: GITHUB_RUN_ATTEMPT,
      imageDigest: EXPECTED_IMAGE_DIGEST === undefined ? null : EXPECTED_IMAGE_DIGEST,
    });
    await writeBuildMarker(SITE_DIR, marker);
  }

  // The handoff written by the build job is mandatory: a cache or transfer
  // failure must fail the deployment, never fall back to an empty document.
  if (!PATH_RULES_HANDOFF) throw new Error("missing required env var PATH_RULES_HANDOFF");
  const pathRules = { handoff: await readFile(PATH_RULES_HANDOFF), expectedCommit: EXPECTED_SOURCE_COMMIT };

  const result = await uploadDirectoryToR2({
    directory: SITE_DIR,
    accountId: R2_ACCOUNT_ID,
    bucket: R2_BUCKET,
    prefix: R2_PREFIX,
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
    sessionToken: R2_SESSION_TOKEN,
    expectedMarker: marker,
    rawStatic: RAW_STATIC === "true",
    pathRules,
  });
  console.log(`done: ${result.uploaded} file(s) uploaded to ${R2_BUCKET}/${R2_PREFIX}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.stack ?? String(err));
    console.error(errorAnnotation("upload-to-r2", err));
    process.exit(1);
  });
}
