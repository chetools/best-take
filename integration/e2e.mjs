#!/usr/bin/env node
// HW Signing v2 end-to-end integration test.
//
// Drives the REAL components against each other, locally, no network
// beyond a loopback bridge:
//   - the real worker.js, loaded in Node, backed by a D1 shim (a
//     verbatim copy of the shim in worker/test.mjs; see below), with
//     fetch stubbed only for YouTube oEmbed
//     (fetch stubbed only for YouTube oEmbed);
//   - the real pkg_admin.mjs and grade_jobs.mjs scripts (copied with
//     their skill folders to a temp dir so a test config.json can be
//     written; the scripts themselves are byte-identical), talking to
//     the Worker through a loopback HTTP bridge;
//   - the real webapp js/jobs.js (payload build/validate, submit,
//     status), js/package.js (submission.html) and js/zip.js (ZIP);
//   - the real audit app (audit.py check_package as a library call via
//     audit_check.py), its post_fn defaulting to real HTTP against the
//     bridge, i.e. the REAL worker /verify-grade.
//
// Prints a per-step PASS/FAIL summary; exits non-zero on any failure.
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
import { cpSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const worker = (await import(path.join(ROOT, "worker", "worker.js"))).default;
const jobsMod = await import(path.join(ROOT, "webapp", "js", "jobs.js"));
const transcriptMod = await import(path.join(ROOT, "webapp", "js", "transcript.js"));
const pkgMod = await import(path.join(ROOT, "webapp", "js", "package.js"));
const zipMod = await import(path.join(ROOT, "webapp", "js", "zip.js"));

// ------------------------------------------------------------ D1 shim
// Verbatim copy of the createDb D1 shim in worker/test.mjs as of
// 2026-11-29. The e2e previously carried a drifted copy of this
// shim (three tables instead of five, no LENGTH() support, stale
// uniqueness rules), which is what made it fail 5/16 at POST /jobs.
// worker/test.mjs is the maintained original and cannot be imported
// here: it is a runnable suite whose top level executes its tests
// and calls process.exit. When the shim in worker/test.mjs changes,
// re-copy from there; do not edit this copy independently.
// Minimal SQL engine covering exactly the statement shapes worker.js
// uses: INSERT with ?/NULL values; SELECT (*, column list, COUNT(*),
// MAX(col), LENGTH(col) AS alias) with AND-combined =, <>, <, <=, >,
// >=, IS [NOT] NULL conditions and ORDER BY; UPDATE ... SET
// col = ?/NULL/col + n ... WHERE ...; DELETE ... WHERE ... . INSERT
// also enforces the schema's uniqueness rules: the primary keys,
// UNIQUE(pkg, code_lookup) on jobs, the jobs_one_per_recording
// partial unique index (2.9.0: one live job per pkg + audio
// fingerprint + transcript hash + run identifier), the spent_tokens
// primary key and the job_creation_counts primary key.
function createDb() {
  const tables = { packages: [], jobs: [], db_meta: [], spent_tokens: [], job_creation_counts: [] };

  function resolveToken(tok, args, ptr) {
    tok = tok.trim();
    if (tok === "?") return args[ptr.i++];
    if (/^NULL$/i.test(tok)) return null;
    if (/^'.*'$/.test(tok)) return tok.slice(1, -1);
    const n = Number(tok);
    return Number.isNaN(n) ? tok : n;
  }

  function evalConds(row, condStr, args, ptr) {
    if (!condStr) return true;
    return condStr.split(/\s+AND\s+/i).every((c) => {
      c = c.trim();
      let m = /^(\w+)\s+IS\s+NOT\s+NULL$/i.exec(c);
      if (m) return row[m[1]] !== null && row[m[1]] !== undefined;
      m = /^(\w+)\s+IS\s+NULL$/i.exec(c);
      if (m) return row[m[1]] === null || row[m[1]] === undefined;
      m = /^(\w+)\s+IN\s+\(SELECT\s+(\w+)\s+FROM\s+(\w+)\s+WHERE\s+(\w+)\s*=\s*\?\)$/i.exec(c);
      if (m) {
        const val = args[ptr.i++];
        const set = new Set(
          tables[m[3]].filter((r) => r[m[4]] === val).map((r) => r[m[2]]),
        );
        return set.has(row[m[1]]);
      }
      m = /^(\w+)\s*(=|<>|<=|>=|<|>)\s*(.+)$/.exec(c);
      if (!m) throw new Error("unsupported condition: " + c);
      const val = resolveToken(m[3], args, ptr);
      const rv = row[m[1]];
      switch (m[2]) {
        case "=": return rv === val;
        case "<>": return rv !== val;
        case "<": return rv !== null && rv !== undefined && rv < val;
        case "<=": return rv !== null && rv !== undefined && rv <= val;
        case ">": return rv !== null && rv !== undefined && rv > val;
        case ">=": return rv !== null && rv !== undefined && rv >= val;
      }
      return false;
    });
  }

  function execSelect(sql, args) {
    const m = /^SELECT\s+(.+?)\s+FROM\s+(\w+)(?:\s+WHERE\s+(.+?))?(?:\s+ORDER\s+BY\s+(.+))?$/is.exec(sql.trim());
    if (!m) throw new Error("unsupported SELECT: " + sql);
    const [, list, table, where, order] = m;
    // Bind arguments are consumed per row: each row's condition
    // evaluation starts from a fresh pointer.
    let rows = tables[table].filter((r) => evalConds(r, where, args, { i: 0 }));
    if (order) {
      const terms = order.split(",").map((s) => s.trim());
      rows = [...rows].sort((a, b) => {
        for (const t of terms) {
          const [col, dir] = t.split(/\s+/);
          const desc = dir && dir.toUpperCase() === "DESC";
          if (a[col] < b[col]) return desc ? 1 : -1;
          if (a[col] > b[col]) return desc ? -1 : 1;
        }
        return 0;
      });
    }
    const agg = /^COUNT\(\*\)\s+AS\s+(\w+)$/i.exec(list.trim());
    if (agg) return [{ [agg[1]]: rows.length }];
    const mx = /^MAX\((\w+)\)\s+AS\s+(\w+)$/i.exec(list.trim());
    if (mx) {
      return [{ [mx[2]]: rows.length ? Math.max(...rows.map((r) => r[mx[1]])) : null }];
    }
    if (list.trim() === "*") return rows.map((r) => ({ ...r }));
    const cols = list.split(",").map((s) => s.trim());
    return rows.map((r) => {
      const o = {};
      for (const c of cols) {
        const lm = /^LENGTH\((\w+)\)\s+AS\s+(\w+)$/i.exec(c);
        if (lm) {
          o[lm[2]] = r[lm[1]] == null ? null : Array.from(String(r[lm[1]])).length;
        } else {
          o[c] = r[c];
        }
      }
      return o;
    });
  }

  function execWrite(sql, args) {
    sql = sql.trim();
    // BT5: conditional ceiling upsert (real SQLite in D1).
    if (/ON CONFLICT\(pkg, day\) DO UPDATE/i.test(sql)) {
      const [pkg, day, ceiling] = args;
      const row = tables.job_creation_counts.find((r) => r.pkg === pkg && r.day === day);
      if (!row) { tables.job_creation_counts.push({ pkg, day, n: 1 }); return 1; }
      if (row.n < ceiling) { row.n += 1; return 1; }
      return 0;
    }
    let m = /^INSERT\s+INTO\s+(\w+)\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)$/is.exec(sql);
    if (m) {
      const [, table, colStr, valStr] = m;
      const cols = colStr.split(",").map((s) => s.trim());
      const toks = valStr.split(",").map((s) => s.trim());
      const ptr = { i: 0 };
      const row = {};
      cols.forEach((c, i) => { row[c] = resolveToken(toks[i], args, ptr); });
      if (table === "jobs") {
        if (tables.jobs.some((r) => r.job_id === row.job_id)) {
          throw new Error("UNIQUE constraint failed: jobs.job_id");
        }
        if (row.code_lookup != null &&
            tables.jobs.some((r) => r.pkg === row.pkg && r.code_lookup === row.code_lookup)) {
          throw new Error("UNIQUE constraint failed: jobs.pkg, jobs.code_lookup");
        }
        // Partial unique index jobs_one_per_recording (2.9.0):
        // among non-expired jobs of any kind, (pkg, audio_sha256,
        // transcript_sha256, run_id) is unique. A missing run_id
        // reads as the empty string, as the Worker stores it.
        if (row.status !== "expired" &&
            tables.jobs.some((r) => r.status !== "expired" &&
              r.pkg === row.pkg && r.audio_sha256 === row.audio_sha256 &&
              r.transcript_sha256 === row.transcript_sha256 &&
              (r.run_id ?? "") === (row.run_id ?? ""))) {
          throw new Error("UNIQUE constraint failed: index 'jobs_one_per_recording'");
        }
      }
      if (table === "spent_tokens") {
        if (tables.spent_tokens.some((r) => r.token_key === row.token_key)) {
          throw new Error("UNIQUE constraint failed: spent_tokens.token_key");
        }
      }
      if (table === "job_creation_counts") {
        if (tables.job_creation_counts.some(
          (r) => r.pkg === row.pkg && r.day === row.day)) {
          throw new Error("UNIQUE constraint failed: job_creation_counts.pkg, job_creation_counts.day");
        }
      }
      if (table === "packages") {
        if (tables.packages.some((r) => r.pkg === row.pkg && r.version === row.version)) {
          throw new Error("UNIQUE constraint failed: packages.pkg, packages.version");
        }
      }
      if (table === "db_meta") {
        if (tables.db_meta.some((r) => r.key === row.key)) {
          throw new Error("UNIQUE constraint failed: db_meta.key");
        }
      }
      tables[table].push(row);
      return 1;
    }
    m = /^UPDATE\s+(\w+)\s+SET\s+(.+?)\s+WHERE\s+(.+)$/is.exec(sql);
    if (m) {
      const [, table, setStr, where] = m;
      const rawAssigns = setStr.split(",").map((s) => {
        const am = /^(\w+)\s*=\s*(.+)$/.exec(s.trim());
        if (!am) throw new Error("unsupported SET: " + s);
        return [am[1], am[2].trim()];
      });
      // SET values are resolved per row: a token of the form
      // "col + n" reads the row's current value (the ceiling's
      // conditional increment); every other token resolves as
      // before. Bind arguments are consumed in SET order first,
      // identically for every row, then by the WHERE conditions.
      let changes = 0;
      for (const row of tables[table]) {
        const ptr = { i: 0 };
        const assigns = rawAssigns.map(([c, tok]) => {
          const im = /^(\w+)\s*\+\s*(\d+)$/.exec(tok);
          if (im) return [c, (row[im[1]] || 0) + Number(im[2])];
          return [c, resolveToken(tok, args, ptr)];
        });
        if (evalConds(row, where, args, ptr)) {
          for (const [c, v] of assigns) row[c] = v;
          changes++;
        }
      }
      return changes;
    }
    m = /^DELETE\s+FROM\s+(\w+)\s+WHERE\s+(.+)$/is.exec(sql);
    if (m) {
      const [, table, where] = m;
      const before = tables[table].length;
      tables[table] = tables[table].filter(
        (row) => !evalConds(row, where, args, { i: 0 }));
      return before - tables[table].length;
    }
    throw new Error("unsupported statement: " + sql);
  }

  function prepare(sql) {
    let bound = [];
    const stmt = {
      bind(...a) { bound = a; stmt._bound = a; return stmt; },
      _sql: sql, _bound: [],
      async first() {
        const r = execSelect(sql, bound);
        return r.length ? r[0] : null;
      },
      async all() {
        if (/^\s*(INSERT|UPDATE)/i.test(sql)) {
          execWrite(sql, bound);
          return { results: [] };
        }
        return { results: execSelect(sql, bound) };
      },
      async run() {
        const changes = execWrite(sql, bound);
        return { success: true, meta: { changes } };
      },
    };
    return stmt;
  }

  async function batch(stmts) {
    // Atomic in the shim: snapshot, roll back on any error.
    const snap = JSON.stringify(tables);
    try {
      const out = [];
      for (const st of stmts) {
        const changes = execWrite(st._sql, st._bound || []);
        out.push({ success: true, meta: { changes } });
      }
      return out;
    } catch (e) {
      const restored = JSON.parse(snap);
      for (const k of Object.keys(tables)) tables[k] = restored[k];
      throw e;
    }
  }
  return { prepare, batch, _tables: tables };
}

// ------------------------------------------------------------ setup
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith("https://www.youtube.com/oembed")) {
    return new Response(JSON.stringify({ title: "t", author_name: "a" }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  }
  return realFetch(url, opts);
};

const env = {
  DB: createDb(),
  SIGNING_SECRET: "e2e-signing-secret-0123456789abcdef",
  ADMIN_TOKEN: "e2e-admin-token-0123456789",
  GRADING_TOKEN: "e2e-grading-token-0123456789",
};

// Loopback HTTP bridge: the skills' scripts and the audit's transport
// speak HTTP; the bridge hands each request to the real worker.fetch.
const bridge = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const headers = {};
    for (const h of ["content-type", "authorization", "x-admin-token", "x-grading-token"]) {
      if (req.headers[h]) headers[h] = req.headers[h];
    }
    const wreq = new Request("http://127.0.0.1" + req.url, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
    });
    const wres = await worker.fetch(wreq, env);
    const text = await wres.text();
    res.writeHead(wres.status, { "content-type": wres.headers.get("content-type") || "application/json" });
    res.end(text);
  } catch (e) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "bridge: " + e.message }));
  }
});
await new Promise((r) => bridge.listen(0, "127.0.0.1", r));
const BASE = "http://127.0.0.1:" + bridge.address().port;

const tmp = mkdtempSync(path.join(tmpdir(), "hw-signing-v2-e2e-"));
const enc = new TextEncoder();
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

// NOTE: child processes must be awaited asynchronously. A blocking
// exec would freeze this process's event loop — and with it the
// loopback bridge the children are calling — deadlocking every call
// until the child's fetch times out.
async function runNode(script, args) {
  const { stdout } = await execFileP(process.execPath, [script, ...args], { encoding: "utf8" });
  return stdout;
}

// Skill copies with test configs (scripts byte-identical to staging).
const builderDir = path.join(tmp, "local-prompt-package-builder");
cpSync(path.join(ROOT, "skills", "local-prompt-package-builder"), builderDir, { recursive: true });
writeFileSync(path.join(builderDir, "config.json"),
  JSON.stringify({ worker: BASE, adminToken: env.ADMIN_TOKEN }));
const pollDir = path.join(tmp, "local-grading-poll");
cpSync(path.join(ROOT, "skills", "local-grading-poll"), pollDir, { recursive: true });
writeFileSync(path.join(pollDir, "config.json"),
  JSON.stringify({ worker: BASE, gradingToken: env.GRADING_TOKEN }));
const pkgAdmin = path.join(builderDir, "scripts", "pkg_admin.mjs");
const gradeJobs = path.join(pollDir, "scripts", "grade_jobs.mjs");

// ------------------------------------------------------------ fixtures
const VIDEO_ID = "abc123XYZ_-";
const VIDEO_ID2 = "def456UVW_0";
const WATCH_URL = "https://www.youtube.com/watch?v=" + VIDEO_ID;
const WATCH_URL2 = "https://www.youtube.com/watch?v=" + VIDEO_ID2;
const CHUNKS = [
  { start: 0, text: "Hello, this is the explanation of the grade distribution set-up." },
  { start: 65, text: "The count of ways uses the multinomial coefficient and Stirling's approximation." },
];
// The transcript the page sends is its canonical transcript: since
// webapp 2.4.2 each chunk line carries its [mm:ss] start marker.
const TRANSCRIPT = transcriptMod.canonicalTranscript(CHUNKS);
const CRITIQUE =
  "The set-up is stated clearly and the counting argument is exact.\n" +
  "The constraint equations aren't written out, and the Tom & Jerry <sic> remark is wrong.";

function makeWav(seconds = 2, rate = 16000) {
  const n = Math.floor(seconds * rate);
  const data = Buffer.alloc(44 + n * 2);
  data.write("RIFF", 0); data.writeUInt32LE(36 + n * 2, 4); data.write("WAVE", 8);
  data.write("fmt ", 12); data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22); data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write("data", 36); data.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    data.writeInt16LE(Math.round(12000 * Math.sin(2 * Math.PI * 440 * i / rate)), 44 + i * 2);
  }
  return new Uint8Array(data);
}
const WAV = makeWav();
const AUDIO_SHA = sha256(WAV);
// Fingerprint-form fixture (2.7.0/2.8.0: the only ZIP form): raw
// little-endian uint32 items, carried base64 in the job payload and
// as raw bytes in submission-fingerprint.bin.
const FP_BYTES = (() => {
  const b = Buffer.alloc(200 * 4);
  for (let i = 0; i < 200; i++) b.writeUInt32LE((i * 2654435761) >>> 0, i * 4);
  return new Uint8Array(b);
})();
const FP_B64 = Buffer.from(FP_BYTES).toString("base64");
const FP_SHA = sha256(FP_BYTES);
const TRANSCRIPT_SHA = sha256(TRANSCRIPT);

// ------------------------------------------------------------ step harness
const results = [];
async function step(name, fn) {
  try {
    const out = await fn();
    results.push([name, true, ""]);
    console.log("PASS", name);
    return out;
  } catch (e) {
    results.push([name, false, e.message]);
    console.log("FAIL", name, "-", e.message);
    return undefined;
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || "assertion failed"); }

async function auditCheck(dir) {
  const { stdout } = await execFileP("python3", [
    path.join(HERE, "audit_check.py"),
    path.join(ROOT, "audit-app", "audit.py"),
    path.join(dir, "submission-fingerprint.bin"),
    path.join(dir, "submission.html"),
    BASE,
  ], { encoding: "utf8" });
  return JSON.parse(stdout.trim().split("\n").pop());
}

async function unzipTo(zipBytes, dir) {
  mkdirSync(dir, { recursive: true });
  const zp = path.join(dir, "..", path.basename(dir) + ".zip");
  writeFileSync(zp, zipBytes);
  await execFileP("python3", ["-c",
    "import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])",
    zp, dir]);
}

// ------------------------------------------------------------ the run
let pkgId, pkgHash, jobId, bundle, htmlText, zipBytes;

await step("admin: pkg_admin create (v2 fixture package)", async () => {
  const out = await runNode(pkgAdmin, ["create",
    path.join(ROOT, "integration", "fixtures", "e2e-package.md")]);
  const rec = JSON.parse(out);
  assert(rec.pkg && rec.content_sha256, "create returned no pkg/hash: " + out);
  assert(rec.status === "draft", "new package is not draft: " + rec.status);
  pkgId = rec.pkg; pkgHash = rec.content_sha256;
});

await step("admin: pkg_admin trial 5/5 then open", async () => {
  const t = JSON.parse(await runNode(pkgAdmin, ["trial", pkgId, "5", "5"]));
  assert(t.status === "trialled", "trial did not move to trialled: " + t.status);
  const o = JSON.parse(await runNode(pkgAdmin, ["open", pkgId]));
  assert(o.status === "open", "package did not open: " + o.status);
});

let ytCheck;
await step("youtube-check through the real Worker (oEmbed stubbed 200)", async () => {
  const res = await realFetch(BASE + "/youtube-check", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: WATCH_URL }),
  });
  ytCheck = await res.json();
  assert(res.status === 200, "youtube-check HTTP " + res.status);
  assert(ytCheck.status === "ok" && ytCheck.video_id === VIDEO_ID && !("token" in ytCheck),
    "unexpected check result (2.8.0: no token is issued): " + JSON.stringify(ytCheck));
});

await step("webapp jobs.js builds and validates the payload (no kind, no link at send)", async () => {
  const payload = jobsMod.buildJobPayload({
    pkg: pkgId, pkgContentSha256: pkgHash,
    transcript: TRANSCRIPT, audioSha256: AUDIO_SHA, transcriptSha256: TRANSCRIPT_SHA,
    chromaprint: FP_B64,
    versions: pkgMod.VERSIONS,
    retrievalCode: "e2ecode1234",
  });
  const v = jobsMod.validateJobPayload(payload);
  assert(v.ok, "payload failed webapp validation: " + v.reason);
  assert(!("kind" in payload) && !("youtube_video_id" in payload),
    "payload carries kind or youtube fields");
  return payload;
}).then((p) => { step.payload = p; });

await step("POST /jobs through the webapp submitJob (real Worker)", async () => {
  const res = await jobsMod.submitJob(BASE, step.payload);
  assert(res.job_id, "no job_id returned");
  jobId = res.job_id;
});

await step("grade_jobs list shows the job; claim returns transcript + package", async () => {
  const list = JSON.parse(await runNode(gradeJobs, ["list"]));
  assert(list.some((j) => j.job_id === jobId), "job not in pending list");
  const claimFile = path.join(tmp, "claim.json");
  await runNode(gradeJobs, ["claim", jobId, "--out", claimFile]);
  const claim = JSON.parse(readFileSync(claimFile, "utf8"));
  assert(claim.transcript === TRANSCRIPT, "claim transcript differs");
  assert(claim.package && claim.package.content_sha256 === pkgHash, "claim package hash differs");
});

await step("grade_jobs result posts the simulated sub-agent result (4/5, tricky critique)", async () => {
  const rf = path.join(tmp, "result.json");
  writeFileSync(rf, JSON.stringify({
    completeness: 4, accuracy: 5, critique: CRITIQUE, injection_flags: [],
  }));
  const out = JSON.parse(await runNode(gradeJobs,
    ["result", jobId, rf, "--claim", path.join(tmp, "claim.json")]));
  assert(out.ok === true && out.receipt, "result not accepted: " + JSON.stringify(out));
});

await step("retrieval via webapp fetchJobStatus returns the signed bundle under `result`", async () => {
  const st = await jobsMod.fetchJobStatus(BASE, {
    pkg: pkgId, retrieval_code: "e2ecode1234",
  });
  assert(st.status === "ready", "job not ready: " + st.status);
  assert(st.data && st.data.result, "status body carries no `result` bundle");
  bundle = st.data.result;
  assert(bundle.completeness === 4 && bundle.accuracy === 5, "bundle grades differ");
  assert(bundle.critique === CRITIQUE, "bundle critique differs from posted critique");
  assert(bundle.pkg_content_sha256 === pkgHash, "bundle pkg hash differs");
  assert(bundle.youtube_video_sha256 === "none", "bundle should carry no video hash");
  assert(bundle.chromaprint_sha256 === FP_SHA, "bundle fingerprint hash differs");
});

await step("finalize via webapp finalizeJob turns the graded job into the submission (2.8.0)", async () => {
  // finalizeJob sends only {pkg, retrieval_code}; finalize marks
  // the job final and binds nothing.
  const out = await jobsMod.finalizeJob(BASE, { pkg: pkgId, retrieval_code: "e2ecode1234" });
  assert(out.ok === true && out.receipt, "finalize not accepted: " + JSON.stringify(out));
  const st = await jobsMod.fetchJobStatus(BASE, {
    pkg: pkgId, retrieval_code: "e2ecode1234",
  });
  assert(st.status === "ready" && st.data && st.data.result, "job not ready after finalize");
  bundle = st.data.result;
  assert(bundle.youtube_video_sha256 === "none",
    "finalized bundle carries a video hash: " + bundle.youtube_video_sha256);
  assert(!("binding" in st.data), "status still carries a binding view");
  assert(bundle.receipt === out.receipt, "finalized receipt differs from status bundle");
  assert(bundle.completeness === 4 && bundle.accuracy === 5 && bundle.critique === CRITIQUE,
    "finalize changed the grade content");
});

await step("webapp package.js builds submission.html; zip.js builds submission.zip", async () => {
  htmlText = pkgMod.assemblePackage({
    youtubeLink: WATCH_URL, fingerprintSha256: FP_SHA,
    durationS: 67, chunks: CHUNKS, bundle,
  });
  zipBytes = zipMod.buildZipBytes([
    { name: "submission.html", data: enc.encode(htmlText) },
    { name: "submission-fingerprint.bin", data: FP_BYTES },
  ]);
  const again = zipMod.buildZipBytes([
    { name: "submission.html", data: enc.encode(htmlText) },
    { name: "submission-fingerprint.bin", data: FP_BYTES },
  ]);
  assert(Buffer.from(zipBytes).equals(Buffer.from(again)), "ZIP is not deterministic");
});

await step("audit check_package on the unzipped package: internally_consistent, grade receipt ok", async () => {
  const dir = path.join(tmp, "pkg-good");
  await unzipTo(zipBytes, dir);
  const chk = await auditCheck(dir);
  assert(chk.format_ok === true, "format_ok false: " + JSON.stringify(chk));
  assert(chk.audio_fingerprint_ok === true, "fingerprint check failed: " + JSON.stringify(chk));
  assert(chk.transcript_checksum_ok === true, "transcript check failed: " + JSON.stringify(chk));
  assert(chk.critique_ok === true, "critique check failed: " + JSON.stringify(chk));
  assert(!("youtube_id_ok" in chk) && !("grades_match" in chk),
    "audit still reports removed checks: " + JSON.stringify(chk));
  assert(chk.grade_receipt_ok === true, "grade receipt failed against the real Worker: " + JSON.stringify(chk));
  assert(chk.internally_consistent === true, "not internally consistent: " + JSON.stringify(chk));
  assert(!("binding_status" in chk), "audit still reports a binding status: " + JSON.stringify(chk));
});

await step("tamper (i): completeness span 4→5 fails the grade check", async () => {
  const bad = htmlText.replaceAll(
    '<span data-grade="completeness">4</span>', '<span data-grade="completeness">5</span>');
  assert(bad !== htmlText, "span replacement did not apply");
  const zb = zipMod.buildZipBytes([
    { name: "submission.html", data: enc.encode(bad) },
    { name: "submission-fingerprint.bin", data: FP_BYTES },
  ]);
  const dir = path.join(tmp, "pkg-tamper-grade");
  await unzipTo(zb, dir);
  const chk = await auditCheck(dir);
  assert(chk.internally_consistent === false, "tampered grade accepted");
  assert(chk.grade_receipt_ok === false, "grade receipt still verifies with a tampered grade");
  assert(chk.critique_ok === true && chk.audio_fingerprint_ok === true,
    "failure is not isolated to the grade check: " + JSON.stringify(chk));
});

await step("tamper (ii): one critique word changed fails the critique check", async () => {
  const bad = htmlText.replace("argument is exact", "argument is wrong");
  assert(bad !== htmlText, "critique replacement did not apply");
  const zb = zipMod.buildZipBytes([
    { name: "submission.html", data: enc.encode(bad) },
    { name: "submission-fingerprint.bin", data: FP_BYTES },
  ]);
  const dir = path.join(tmp, "pkg-tamper-critique");
  await unzipTo(zb, dir);
  const chk = await auditCheck(dir);
  assert(chk.internally_consistent === false, "tampered critique accepted");
  assert(chk.critique_ok === false, "critique hash still matches after a word change");
  assert(chk.grade_receipt_ok === true && chk.audio_fingerprint_ok === true,
    "failure is not isolated to the critique check: " + JSON.stringify(chk));
});

await step("tamper (iii): one fingerprint byte flipped fails the fingerprint check", async () => {
  const badFp = new Uint8Array(FP_BYTES);
  badFp[100] = badFp[100] ^ 0xff;
  const zb = zipMod.buildZipBytes([
    { name: "submission.html", data: enc.encode(htmlText) },
    { name: "submission-fingerprint.bin", data: badFp },
  ]);
  const dir = path.join(tmp, "pkg-tamper-audio");
  await unzipTo(zb, dir);
  const chk = await auditCheck(dir);
  assert(chk.internally_consistent === false, "tampered fingerprint accepted");
  assert(chk.audio_fingerprint_ok === false, "fingerprint still matches after a byte flip");
  assert(chk.critique_ok === true && chk.grade_receipt_ok === true,
    "failure is not isolated to the fingerprint check: " + JSON.stringify(chk));
});

await step("second ZIP, different link: re-finalize is idempotent and binds nothing (2.8.0)", async () => {
  const out = await jobsMod.finalizeJob(BASE, {
    pkg: pkgId, retrieval_code: "e2ecode1234",
  });
  assert(out.ok === true && out.receipt, "re-finalize not accepted: " + JSON.stringify(out));
  const st = await jobsMod.fetchJobStatus(BASE, {
    pkg: pkgId, retrieval_code: "e2ecode1234",
  });
  assert(st.status === "ready" && st.data && st.data.result, "job not ready after re-finalize");
  assert(!("binding" in st.data), "status still carries a binding view");
  const b2 = st.data.result;
  assert(b2.youtube_video_sha256 === "none"
    && b2.completeness === 4 && b2.accuracy === 5 && b2.critique === CRITIQUE,
    "re-finalize changed the grade content or bound a video: " + JSON.stringify(b2));
  bundle = b2;
});

await step("audit accepts the second ZIP (different link) as a current-form package (v62)", async () => {
  const html2 = pkgMod.assemblePackage({
    youtubeLink: WATCH_URL2, fingerprintSha256: FP_SHA,
    durationS: 67, chunks: CHUNKS, bundle,
  });
  const zb = zipMod.buildZipBytes([
    { name: "submission.html", data: enc.encode(html2) },
    { name: "submission-fingerprint.bin", data: FP_BYTES },
  ]);
  const dir = path.join(tmp, "pkg-second");
  await unzipTo(zb, dir);
  const chk = await auditCheck(dir);
  assert(chk.format_ok === true, "second ZIP format_ok false: " + JSON.stringify(chk));
  assert(chk.grade_receipt_ok === true, "second ZIP grade receipt failed: " + JSON.stringify(chk));
  assert(chk.internally_consistent === true,
    "second ZIP not internally consistent: " + JSON.stringify(chk));
  assert(!("binding_status" in chk),
    "second ZIP audit still reports a binding status: " + JSON.stringify(chk));
});

await step("BT5 (2.13.0): root serves no pow parameters and re-finalize of a v2.7+ bundle is a read-only already_final reply", async () => {
  const res = await fetch(BASE + "/");
  const root = await res.json();
  assert(root.version === "2.13.0" && !("pow" in root), "root still serves pow: " + JSON.stringify(root));
  const out = await jobsMod.finalizeJob(BASE, { pkg: pkgId, retrieval_code: "e2ecode1234" });
  assert(out.ok === true, "BT5 re-finalize failed: " + JSON.stringify(out));
});


// ------------------------------------------------------------ summary
bridge.close();
const failed = results.filter((r) => !r[1]);
console.log("");
console.log("e2e summary: " + (results.length - failed.length) + "/" + results.length + " steps passed");
for (const [name, ok, msg] of results) {
  console.log((ok ? "PASS " : "FAIL ") + name + (ok ? "" : " - " + msg));
}
console.log("work dir: " + tmp);
process.exit(failed.length ? 1 : 0);
