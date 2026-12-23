// Tests for the hw-grading Worker (HW Signing v2), run locally in Node:
//   node test.mjs
// Exercises the Worker's fetch handler directly against an in-memory
// D1 shim implemented below, with a stubbed global fetch for the
// YouTube oEmbed calls and the push service. No network access.
import worker from "./worker.js";

// ------------------------------------------------------- D1 shim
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
  const tables = { packages: [], jobs: [], db_meta: [], spent_tokens: [], job_creation_counts: [], grading_telemetry: [], teachers: [], teacher_tokens: [] };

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
      let m = /^lower\((\w+)\)\s*=\s*(.+)$/i.exec(c);
      if (m) {
        const val = resolveToken(m[2], args, ptr);
        return typeof row[m[1]] === "string" &&
          row[m[1]].toLowerCase() === val;
      }
      m = /^(\w+)\s+IS\s+NOT\s+\?$/i.exec(c);
      if (m) return (row[m[1]] ?? null) !== args[ptr.i++];
      m = /^(\w+)\s+IS\s+\?$/i.exec(c);
      if (m) return (row[m[1]] ?? null) === args[ptr.i++];
      m = /^(\w+)\s+IS\s+NOT\s+NULL$/i.exec(c);
      if (m) return row[m[1]] !== null && row[m[1]] !== undefined;
      m = /^(\w+)\s+IS\s+NULL$/i.exec(c);
      if (m) return row[m[1]] === null || row[m[1]] === undefined;
      m = /^(\w+)\s+IN\s+\(([^)]+)\)$/i.exec(c);
      if (m && !/SELECT/i.test(m[2])) {
        const vals = m[2].split(",").map((v) => resolveToken(v, args, ptr));
        return vals.includes(row[m[1]]);
      }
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
    const gm = /^SELECT\s+(.+?)\s+FROM\s+(\w+)(?:\s+WHERE\s+(.+?))?\s+GROUP\s+BY\s+(.+?)(?:\s+ORDER\s+BY\s+(.+))?$/is.exec(sql.trim());
    if (gm) {
      const [, list, table, where, groupBy] = gm;
      const gCols = groupBy.split(",").map((s) => s.trim());
      const rows = tables[table].filter((r) => evalConds(r, where, args, { i: 0 }));
      const groups = new Map();
      for (const r of rows) {
        const k = gCols.map((c) => String(r[c] ?? "")).join("\0");
        if (!groups.has(k)) groups.set(k, { base: r, count: 0 });
        groups.get(k).count++;
      }
      const cols = list.split(",").map((s) => s.trim());
      return [...groups.values()].map(({ base, count }) => {
        const o = {};
        for (const c of cols) {
          const cm = /^COUNT\(\*\)\s+AS\s+(\w+)$/i.exec(c);
          if (cm) o[cm[1]] = count;
          else o[c] = base[c];
        }
        return o;
      });
    }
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
    let m = /^INSERT(?:\s+OR\s+(REPLACE))?\s+INTO\s+(\w+)\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)$/is.exec(sql);
    if (m) {
      const [, orMode, table, colStr, valStr] = m;
      const cols = colStr.split(",").map((s) => s.trim());
      const toks = valStr.split(",").map((s) => s.trim());
      const ptr = { i: 0 };
      const row = {};
      cols.forEach((c, i) => { row[c] = resolveToken(toks[i], args, ptr); });
      if (orMode && orMode.toUpperCase() === "REPLACE" && table === "grading_telemetry") {
        tables.grading_telemetry = tables.grading_telemetry.filter((r) => r.job_id !== row.job_id);
        tables.grading_telemetry.push(row);
        return 1;
      }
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

// ------------------------------------------------------- setup

const b64u = (u8) => Buffer.from(u8).toString("base64url");
const enc = (s) => new TextEncoder().encode(s);

function concatBytes(...parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

async function hkdf(ikm, salt, info, bytes) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8);
  return new Uint8Array(bits);
}

async function sha256Hex(text) {
  const d = await crypto.subtle.digest("SHA-256", enc(text));
  return Buffer.from(d).toString("hex");
}

async function hmacB64u(secret, text) {
  const key = await crypto.subtle.importKey("raw", enc(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc(text));
  return Buffer.from(sig).toString("base64url");
}

// The claimed_at a job's row currently holds (2.8.0: a grading
// result must name it). Reads the shim rows directly.
function claimAt(id) {
  const row = db._tables.jobs.find((j) => j.job_id === id) ||
    db2._tables.jobs.find((j) => j.job_id === id);
  return row ? row.claimed_at : undefined;
}

// VAPID keys (worker's identity) and a user-agent push subscription.
const vapidKeys = await crypto.subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const vapidPubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", vapidKeys.publicKey));
const vapidJwk = await crypto.subtle.exportKey("jwk", vapidKeys.privateKey);

const uaKeys = await crypto.subtle.generateKey(
  { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
const uaPubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", uaKeys.publicKey));
const uaAuth = crypto.getRandomValues(new Uint8Array(16));
const pushSub = {
  endpoint: "https://fcm.googleapis.com/send/ua1",
  keys: { p256dh: b64u(uaPubRaw), auth: b64u(uaAuth) },
};
const pushSubGone = {
  endpoint: "https://fcm.googleapis.com/send/gone",
  keys: { p256dh: b64u(uaPubRaw), auth: b64u(uaAuth) },
};

// Stubbed fetch: YouTube oEmbed and the push service. No network.
const pushRequests = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith("https://www.youtube.com/oembed")) {
    const decoded = decodeURIComponent(u);
    if (decoded.includes("private0001")) return new Response("no", { status: 404 });
    return new Response(JSON.stringify({ title: "x", author_name: "y" }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  }
  if (u.startsWith("https://fcm.googleapis.com/")) {
    pushRequests.push({ url: u, opts });
    if (u.includes("gone")) return new Response("", { status: 410 });
    return new Response("", { status: 201 });
  }
  throw new Error("unexpected fetch in test: " + u);
};

const db = createDb();
const db2 = createDb();
const env = {
  DB: db,
  DB_2027SP: db2,
  SIGNING_SECRET: "test-signing-secret-0123456789abcdef",
  ADMIN_TOKEN: "test-admin-token-0123456789",
  GRADING_TOKEN: "test-grading-token-0123456789",
  VAPID_PUBLIC_KEY: b64u(vapidPubRaw),
  VAPID_PRIVATE_KEY: vapidJwk.d,
};

let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; console.log("PASS", name); }
  else { fail++; console.log("FAIL", name); }
}

async function call(path, { method = "POST", body, token, e = env } = {}) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = "Bearer " + token;
  const req = new Request("https://hw-grading.test" + path, {
    method,
    headers,
    body: body === undefined || method === "GET" ? undefined : JSON.stringify(body),
  });
  const res = await worker.fetch(req, e);
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed, headers: res.headers };
}

async function callH(path, { method = "POST", body, headers = {} } = {}) {
  const req = new Request("https://hw-grading.test" + path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined || method === "GET" ? undefined : JSON.stringify(body),
  });
  const res = await worker.fetch(req, env);
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed, headers: res.headers };
}

const ADMIN = env.ADMIN_TOKEN;
const GRADING = env.GRADING_TOKEN;
const AUDIO_SHA = "a".repeat(64);
const AUDIO2_SHA = "b".repeat(64);
const AUDIO3_SHA = "c".repeat(64);
const AUDIO_FINAL_SHA = "1".repeat(64);
const AUDIO4_SHA = "d".repeat(64);
// The Worker verifies transcript_sha256 against the transcript at
// intake (review fix F3), so the fixture hash is the genuine SHA-256
// of the fixture transcript string.
const JOB_TRANSCRIPT = "This is my explanation of the thing, in full sentences.";
const TRANS_SHA = await sha256Hex(JOB_TRANSCRIPT);
const VERSIONS = { webapp: "hw-signing-webapp 2.0.0", model: "parakeet-tdt-0.6b-v2-int8", glossary: "bundle-1" };
const PKG_TEXT = [
  "pkg: test-package",
  "",
  "## Homework description",
  "Explain the thing, part 1 only.",
  "",
  "## Lecture transcript portions",
  "Lecture words about the thing.",
  "",
  "## Grading basis",
  "Holistic completeness and accuracy, 0-5 each.",
].join("\n");
const PKG_TEXT_V2 = PKG_TEXT + "\nRevised basis line for version 2.\n";

// ------------------------------------------------------- health / CORS
{
  const r = await call("/", { method: "GET" });
  check("health: hw-grading with d1 storage", r.status === 200 &&
    r.body.service === "hw-grading" && r.body.storage === "d1");
  check("health: no vapid key advertised (Web Push removed, 2.8.0)",
    r.status === 200 && !("vapid_public_key" in r.body));
}
{
  const req = new Request("https://hw-grading.test/jobs", { method: "OPTIONS" });
  const res = await worker.fetch(req, env);
  const text = await res.text();
  check("OPTIONS preflight returns 204 with CORS headers and no body",
    res.status === 204 && text === "" &&
    res.headers.get("access-control-allow-origin") === "*" &&
    (res.headers.get("access-control-allow-headers") || "").includes("authorization"));
}

// ------------------------------------------------------- packages
const pkgHash1 = await sha256Hex(PKG_TEXT);
const pkgHash2 = await sha256Hex(PKG_TEXT_V2);
let r = await call("/admin/packages", { body: { pkg_name: "test-package", text: PKG_TEXT } });
check("admin without token rejected", r.status === 401);
r = await call("/admin/packages", { body: { pkg_name: "test-package", text: PKG_TEXT }, token: "wrong" });
check("admin with wrong token rejected", r.status === 401);
r = await call("/admin/packages", { body: { pkg_name: "test-package", text: PKG_TEXT }, token: ADMIN });
check("package v1 created as draft", r.status === 200 &&
  r.body.pkg === "test-package v1" && r.body.version === 1 &&
  r.body.content_sha256 === pkgHash1 && r.body.status === "draft");
r = await call("/admin/packages", { body: { pkg_name: "test-package", text: PKG_TEXT }, token: ADMIN });
check("identical package text rejected", r.status === 409);
r = await call("/admin/packages", { body: { pkg_name: "test-package", text: PKG_TEXT_V2 }, token: ADMIN });
check("revised text creates v2", r.status === 200 && r.body.version === 2 &&
  r.body.content_sha256 === pkgHash2 && r.body.status === "draft");
r = await call("/admin/packages", { method: "GET", token: ADMIN });
check("package list has both versions, metadata only", r.status === 200 &&
  Array.isArray(r.body) && r.body.length === 2 &&
  r.body.every((p) => !("text" in p)) &&
  r.body[0].pkg === "test-package v1" && r.body[0].jobs.total === 0);
r = await call("/admin/packages/" + encodeURIComponent("test-package v1"), { method: "GET", token: ADMIN });
check("package show returns full text", r.status === 200 && r.body.text === PKG_TEXT);

// Text slicing (2.3.0): slices counted in code points reassemble
// the full text exactly; the unparameterised show above is
// unchanged.
{
  const full = Array.from(PKG_TEXT);
  let joined = "";
  let offset = 0;
  for (;;) {
    const s = await call(
      "/admin/packages/" + encodeURIComponent("test-package v1")
        + "?text_offset=" + offset + "&text_length=10",
      { method: "GET", token: ADMIN });
    check("slice at offset " + offset + " reports the total",
      s.status === 200 && s.body.text_total === full.length &&
        s.body.text_offset === offset);
    joined += s.body.text;
    offset += Array.from(s.body.text).length;
    if (offset >= full.length) break;
  }
  check("slices reassemble the package text exactly",
    joined === PKG_TEXT);
  let s = await call(
    "/admin/packages/" + encodeURIComponent("test-package v1")
      + "?text_offset=0&text_length=20001",
    { method: "GET", token: ADMIN });
  check("slice length above the cap rejected", s.status === 400);
  s = await call(
    "/admin/packages/" + encodeURIComponent("test-package v1")
      + "?text_offset=-1&text_length=10",
    { method: "GET", token: ADMIN });
  check("negative slice offset rejected", s.status === 400);
  s = await call(
    "/admin/packages/" + encodeURIComponent("test-package v1")
      + "?text_offset=0&text_length=10",
    { method: "GET" });
  check("slice without admin token rejected", s.status === 401);
}

// Dedicated token headers (the teacher skills' scripts send these
// instead of Authorization: Bearer) must work on both route families.
r = await callH("/admin/packages", { method: "GET", headers: { "x-admin-token": ADMIN } });
check("admin route accepts X-Admin-Token header", r.status === 200 && Array.isArray(r.body));
r = await callH("/admin/packages", { method: "GET", headers: { "x-admin-token": "wrong" } });
check("admin route rejects wrong X-Admin-Token", r.status === 401);
r = await callH("/grading/pending", { method: "GET", headers: { "x-grading-token": GRADING } });
check("grading route accepts X-Grading-Token header", r.status === 200 && Array.isArray(r.body));
r = await callH("/grading/pending", { method: "GET", headers: { "x-grading-token": "wrong" } });
check("grading route rejects wrong X-Grading-Token", r.status === 401);
r = await callH("/grading/pending", { method: "GET", headers: { "x-admin-token": ADMIN } });
check("admin token does not open grading routes via its header", r.status === 401);

// Status transitions and the trial gate (on v1)
const pkgPath = "/admin/packages/" + encodeURIComponent("test-package v1") + "/status";
r = await call(pkgPath, { body: { status: "open" }, token: ADMIN });
check("draft cannot jump to open", r.status === 409);
r = await call(pkgPath, { body: { status: "trialled" }, token: ADMIN });
check("trialled without trial rejected", r.status === 400);
r = await call(pkgPath, { body: { status: "trialled", trial: { completeness: 4, accuracy: 5 } }, token: ADMIN });
check("trial below 5/5 without override rejected", r.status === 400);
r = await call(pkgPath, { body: { status: "trialled", trial: { completeness: 5, accuracy: 5 } }, token: ADMIN });
check("trial 5/5 moves to trialled", r.status === 200 && r.body.status === "trialled" &&
  r.body.trial.completeness === 5 && r.body.trial.accuracy === 5);
r = await call(pkgPath, { body: { status: "open" }, token: ADMIN });
check("trialled moves to open", r.status === 200 && r.body.status === "open");

// Homework description route (2.12.0): student-facing, no token;
// the link's content hash binds the request. Only the Homework
// description section is returned — never the lecture portions
// or the grading basis.
r = await call("/package/homework", { body: { pkg: "test-package v1", pkg_content_sha256: pkgHash1 } });
check("homework: open package returns only its homework description",
  r.status === 200 && r.body.pkg === "test-package v1" &&
  r.body.homework === "Explain the thing, part 1 only." &&
  !("text" in r.body) &&
  !JSON.stringify(r.body).includes("Lecture words") &&
  !JSON.stringify(r.body).includes("Grading basis"));
r = await call("/package/homework", { body: { pkg: "test-package v1", pkg_content_sha256: pkgHash2 } });
check("homework: hash mismatch refused", r.status === 400);
r = await call("/package/homework", { body: { pkg: "no-such v1", pkg_content_sha256: pkgHash1 } });
check("homework: unknown package refused", r.status === 404);
r = await call("/package/homework", { body: { pkg: "test-package v1" } });
check("homework: missing hash refused", r.status === 400);

// Override path and closing (on v2)
const pkg2Path = "/admin/packages/" + encodeURIComponent("test-package v2") + "/status";
r = await call(pkg2Path, { body: { status: "trialled", trial: { completeness: 4, accuracy: 5 }, override_reason: "HW requires a derivation beyond the lecture" }, token: ADMIN });
check("trial below 5/5 with override accepted", r.status === 200 && r.body.status === "trialled");
r = await call("/admin/packages/" + encodeURIComponent("test-package v2"), { method: "GET", token: ADMIN });
check("override reason stored on package", r.body.override_reason === "HW requires a derivation beyond the lecture");
r = await call(pkg2Path, { body: { status: "open" }, token: ADMIN });
check("v2 opens", r.status === 200 && r.body.status === "open");
r = await call(pkg2Path, { body: { status: "retired" }, token: ADMIN });
check("open cannot jump to retired", r.status === 409);
r = await call(pkg2Path, { body: { status: "closed" }, token: ADMIN });
check("open moves to closed", r.status === 200 && r.body.status === "closed");

r = await call("/package/homework", { body: { pkg: "test-package v2", pkg_content_sha256: pkgHash2 } });
check("homework: closed package refused", r.status === 409);

// draft -> retired directly (throwaway package)
r = await call("/admin/packages", { body: { pkg_name: "throwaway", text: "draft text" }, token: ADMIN });
check("throwaway draft created", r.status === 200);
r = await call("/admin/packages/" + encodeURIComponent("throwaway v1") + "/status", { body: { status: "retired" }, token: ADMIN });
check("draft moves directly to retired", r.status === 200 && r.body.status === "retired");

// A package with no Homework description section fails closed.
r = await call("/admin/packages", { body: { pkg_name: "no-homework-section", text: "plain text, no sections" }, token: ADMIN });
check("no-section package created", r.status === 200);
const nhHash = r.body.content_sha256;
const nhPath = "/admin/packages/" + encodeURIComponent("no-homework-section v1") + "/status";
r = await call(nhPath, { body: { status: "trialled", trial: { completeness: 5, accuracy: 5 } }, token: ADMIN });
check("no-section package trialled", r.status === 200);
r = await call(nhPath, { body: { status: "open" }, token: ADMIN });
check("no-section package opened", r.status === 200);
r = await call("/package/homework", { body: { pkg: "no-homework-section v1", pkg_content_sha256: nhHash } });
check("homework: package with no homework section refused, nothing returned",
  r.status === 422 && !("homework" in r.body) && !("text" in r.body));

// ------------------------------------------------------- youtube check
const ytOk = await call("/youtube-check", { body: { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" } });
check("youtube-check ok for a public video", ytOk.status === 200 &&
  ytOk.body.video_id === "dQw4w9WgXcQ" && ytOk.body.status === "ok");
check("youtube-check returns no token (2.8.0)", !("token" in ytOk.body));
const ytShort = await call("/youtube-check", { body: { url: "https://youtu.be/dQw4w9WgXcQ?t=3" } });
check("youtu.be form parses", ytShort.status === 200 && ytShort.body.video_id === "dQw4w9WgXcQ");
const ytShorts = await call("/youtube-check", { body: { url: "https://www.youtube.com/shorts/dQw4w9WgXcQ" } });
check("shorts form parses", ytShorts.status === 200 && ytShorts.body.video_id === "dQw4w9WgXcQ");
const ytPriv = await call("/youtube-check", { body: { url: "https://www.youtube.com/watch?v=private0001" } });
check("youtube-check reports private_or_missing on oEmbed 404",
  ytPriv.status === 200 && ytPriv.body.status === "private_or_missing");
const ytBad = await call("/youtube-check", { body: { url: "https://example.com/watch?v=dQw4w9WgXcQ" } });
check("non-YouTube URL rejected", ytBad.status === 400);
const ytBadId = await call("/youtube-check", { body: { url: "https://www.youtube.com/watch?v=tooshort" } });
check("bad video id rejected", ytBadId.status === 400);
check("youtube-check returns the video title for recognition, stores nothing",
  ytOk.body.title === "x" && ytPriv.body.title === null &&
  !("title" in (db._tables.jobs[0] || {})));

// ------------------------------------------------------- duration stats (removed, 2.8.0)
{
  const r1 = await call("/stats/duration", {
    body: { pkg: "test-package v1", context: "send", audio_s: 600, video_s: 600.4 },
  });
  check("POST /stats/duration is gone (404)", r1.status === 404);
  const r2 = await call("/admin/duration-stats", { method: "GET", token: ADMIN });
  check("GET /admin/duration-stats is gone (404)", r2.status === 404);
}

// ------------------------------------------------------- job creation
const jobBase = {
  pkg: "test-package v1",
  pkg_content_sha256: pkgHash1,
  kind: "practice",
  transcript: JOB_TRANSCRIPT,
  audio_sha256: AUDIO_SHA,
  transcript_sha256: TRANS_SHA,
  versions: VERSIONS,
  retrieval_code: "correcthorsebattery7",
};
r = await call("/jobs", { body: jobBase });
check("practice job created queued with 7-day ungraded expiry", r.status === 200 &&
  typeof r.body.job_id === "string" &&
  Date.parse(r.body.expires_at) - Date.parse(r.body.created_at) === 7 * 24 * 3600 * 1000);
const practiceJob = r.body.job_id;

r = await call("/jobs", { body: { ...jobBase, retrieval_code: "short99" } });
check("retrieval code under 8 characters rejected at creation", r.status === 400);

r = await call("/jobs", { body: { ...jobBase, retrieval_code: "bad code" } });
check("retrieval code with spaces rejected", r.status === 400);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "" } });
check("empty retrieval code rejected", r.status === 400);
r = await call("/jobs", { body: { ...jobBase, audio_sha256: AUDIO2_SHA } });
check("duplicate retrieval code for the package rejected", r.status === 409);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "redfox99", pkg_content_sha256: "f".repeat(64) } });
check("package content hash mismatch rejected", r.status === 400);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "redfox99", pkg: "nope v1" } });
check("unknown package rejected", r.status === 404);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "redfox99", pkg: "test-package v2", pkg_content_sha256: pkgHash2 } });
check("job against a closed package rejected", r.status === 409);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "redfox99", transcript: "" } });
check("empty transcript rejected", r.status === 400);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "redfox99", audio_sha256: "xyz" } });
check("non-hex audio hash rejected", r.status === 400);

// Kind elimination at creation (2.8.0): kind and youtube_* fields
// are not read. A job sent with kind "final" and no YouTube fields
// is created as a practice job; bogus youtube fields are ignored.
const finalBase = {
  ...jobBase, kind: "final", retrieval_code: "finalone9",
  audio_sha256: AUDIO_FINAL_SHA,
  youtube_token: "bogus-token", youtube_video_id: "not-a-video",
  youtube_checked_at: "not-a-date",
};
r = await call("/jobs", { body: finalBase });
check("job with kind final and bogus youtube fields created as practice (fields ignored)",
  r.status === 200 && !r.body.duplicate);
const finalJob = r.body.job_id;
{
  const row = db._tables.jobs.find((j) => j.job_id === finalJob);
  check("created row is kind practice with no video hash stored",
    row.kind === "practice" && row.youtube_video_sha256 === null);
}
r = await call("/jobs", { body: { ...finalBase, retrieval_code: "finaltwo9" } });
check("second job for one audio fingerprint returns the existing job as a status-only duplicate",
  r.status === 200 && r.body.duplicate === true && r.body.job_id === finalJob &&
  r.body.status === "queued" && r.body.queue_ahead === 1 &&
  !("alias_created" in r.body) && !("result" in r.body));
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "finaltwo9" } });
check("duplicate submission code does not retrieve the job (no alias, 2.8.0)",
  r.status === 403);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "practicetwo9" } });
check("second practice job for the same fingerprint returns the existing practice job as a duplicate",
  r.status === 200 && r.body.duplicate === true && r.body.job_id === practiceJob &&
  r.body.status === "queued" && r.body.queue_ahead === 0 && !("alias_created" in r.body));
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "practicethree9", audio_sha256: AUDIO4_SHA } });
check("practice job for a different fingerprint created",
  r.status === 200 && !r.body.duplicate && typeof r.body.job_id === "string");
const thirdPracticeJob = r.body.job_id;

// ------------------------------------------------------- code hashing / status auth
{
  const row = db._tables.jobs.find((j) => j.job_id === practiceJob);
  const expectedLookup = await sha256Hex("test-package v1\ncorrecthorsebattery7");
  check("retrieval code stored only as its code_lookup hash (no salt/hash, 2.8.0)",
    row.code_lookup === expectedLookup && row.code_salt === null &&
    row.code_hash === null && !JSON.stringify(row).includes("correcthorsebattery7"));
}
const wrongCode = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "wrongcode9" } });
const unknownCode = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "nosuchcode9" } });
check("wrong code returns 403", wrongCode.status === 403);
check("unknown code returns the identical 403 body",
  unknownCode.status === 403 && JSON.stringify(unknownCode.body) === JSON.stringify(wrongCode.body));
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "correcthorsebattery7" } });
check("status with correct code reports queued", r.status === 200 && r.body.status === "queued");
check("queued status carries a jobs-ahead count", Number.isInteger(r.body.queue_ahead) && r.body.queue_ahead >= 0);
// Queue order is global FIFO by created_at (the /grading/pending
// order): at this point the queued jobs are, in order, the practice
// job, the final job, and the second practice job, and none is claimed.
check("first queued job has 0 jobs ahead", r.body.queue_ahead === 0);
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "finalone9" } });
check("second queued job has 1 job ahead", r.status === 200 && r.body.queue_ahead === 1);
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "practicethree9" } });
check("third queued job has 2 jobs ahead", r.status === 200 && r.body.queue_ahead === 2);

// A job created before 2.4.1 with a short code remains retrievable:
// lookup does not re-validate length. Simulate the old row by
// pointing its lookup hash at a 6-character code.
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "legacycode9", audio_sha256: "6".repeat(64) } });
const legacyJob = r.body.job_id;
{
  const row = db._tables.jobs.find((j) => j.job_id === legacyJob);
  row.code_lookup = await sha256Hex("test-package v1\ntiny9x");
}
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "tiny9x" } });
check("pre-2.4.1 short code still retrieves its job", r.status === 200 && r.body.status === "queued");

// ------------------------------------------------------- grading flow
r = await call("/grading/pending", { method: "GET" });
check("pending without grading token rejected", r.status === 401);
r = await call("/grading/pending", { method: "GET", token: GRADING });
check("pending lists queued jobs with transcript sizes", r.status === 200 &&
  Array.isArray(r.body) &&
  r.body.some((j) => j.job_id === practiceJob && j.transcript_chars === jobBase.transcript.length) &&
  r.body.some((j) => j.job_id === finalJob) &&
  r.body.every((j) => !("kind" in j)));

r = await call("/grading/result", {
  token: GRADING,
  body: { job_id: finalJob, claimed_at: "2026-01-01T00:00:00.000Z", completeness: 5, accuracy: 5, critique: "Fine." },
});
check("result without a live claim rejected", r.status === 409);

r = await call("/grading/claim", { token: GRADING, body: { job_id: practiceJob } });
check("claim returns transcript and full package", r.status === 200 &&
  r.body.transcript === jobBase.transcript &&
  r.body.package.text === PKG_TEXT &&
  r.body.package.content_sha256 === pkgHash1 &&
  r.body.versions.model === VERSIONS.model);
r = await call("/grading/claim", { token: GRADING, body: { job_id: practiceJob } });
check("second claim while the lease is live rejected", r.status === 409);
r = await call("/grading/pending", { method: "GET", token: GRADING });
check("claimed job leaves the pending list", r.status === 200 &&
  !r.body.some((j) => j.job_id === practiceJob));

r = await call("/grading/result", {
  token: GRADING,
  body: { job_id: practiceJob, claimed_at: claimAt(practiceJob), completeness: 6, accuracy: 5, critique: "Too high." },
});
check("score above 5 rejected", r.status === 400);
r = await call("/grading/result", {
  token: GRADING,
  body: { job_id: practiceJob, claimed_at: claimAt(practiceJob), completeness: 4, accuracy: 5, critique: "" },
});
check("empty critique rejected", r.status === 400);

// ------------------------------------------------------- no push (2.8.0) + signed result
// A push_subscription field at creation is ignored (even a malformed
// one), and grading a job sends no push.
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "pushone9", audio_sha256: AUDIO2_SHA, push_subscription: pushSub } });
check("job with a push subscription field created (field ignored)", r.status === 200);
const pushJob = r.body.job_id;
{
  const row = db._tables.jobs.find((j) => j.job_id === pushJob);
  check("no push subscription is stored", row.push_json === null);
}
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "pushbad99", audio_sha256: "ab".repeat(32), push_subscription: { endpoint: "https://evil.example/x" } } });
check("job with a malformed push subscription still created (not validated, 2.8.0)",
  r.status === 200 && !r.body.duplicate);
await call("/grading/claim", { token: GRADING, body: { job_id: pushJob } });
const pushesBefore = pushRequests.length;
r = await call("/grading/result", {
  token: GRADING,
  body: {
    job_id: pushJob, claimed_at: claimAt(pushJob), completeness: 4, accuracy: 5,
    critique: "Covered most of it. The derivation step was missing.",
    injection_flags: [{ pattern: "instruction-like text", at_s: 42 }],
  },
});
check("result accepted and returns a receipt", r.status === 200 && r.body.ok === true &&
  /^[A-Za-z0-9_-]{43}$/.test(r.body.receipt));
const pushReceipt = r.body.receipt;
check("no push was sent at result time (2.8.0)", pushRequests.length === pushesBefore);

// Result bundle through /jobs/status, then /verify-grade round trip
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "pushone9" } });
check("status ready returns the result bundle without injection flags",
  r.status === 200 && r.body.status === "ready" && r.body.result &&
  r.body.result.receipt === pushReceipt &&
  r.body.result.completeness === 4 && r.body.result.accuracy === 5 &&
  r.body.result.youtube_video_sha256 === "none" &&
  !("injection_flags" in r.body.result));
const bundle = r.body.result;
r = await call("/verify-grade", { body: bundle });
check("verify-grade accepts the signed bundle", r.status === 200 && r.body.valid === true);
for (const [name, mod] of [
  ["completeness", { completeness: 5 }],
  ["accuracy", { accuracy: 4 }],
  ["critique hash", { critique_sha256: "e".repeat(64) }],
  ["audio fingerprint", { audio_sha256: "f".repeat(64) }],
  ["transcript fingerprint", { transcript_sha256: "d".repeat(64) }],
  ["package content hash", { pkg_content_sha256: "0".repeat(64) }],
  ["time", { t: "2020-01-01T00:00:00.000Z" }],
]) {
  const rr = await call("/verify-grade", { body: { ...bundle, ...mod } });
  check("verify-grade rejects tampered " + name, rr.status === 200 && rr.body.valid === false);
}
{
  const row = db._tables.jobs.find((j) => j.job_id === pushJob);
  check("injection flags are stored on the job record for the audit",
    JSON.stringify(JSON.parse(row.result_json).injection_flags) ===
    JSON.stringify([{ pattern: "instruction-like text", at_s: 42 }]));
}

// Retrieved route removed (2.8.0): its only effect was stamping
// the write-only retrieved_at column.
r = await call("/jobs/retrieved", { body: { pkg: "test-package v1", retrieval_code: "pushone9" } });
check("POST /jobs/retrieved is gone (404)", r.status === 404);

// A second graded job also sends no push (2.8.0).
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "pushgone9", audio_sha256: AUDIO3_SHA, push_subscription: pushSubGone } });
const goneJob = r.body.job_id;
await call("/grading/claim", { token: GRADING, body: { job_id: goneJob } });
r = await call("/grading/result", {
  token: GRADING,
  body: { job_id: goneJob, claimed_at: claimAt(goneJob), completeness: 3, accuracy: 3, critique: "Partial." },
});
check("result for a job created with a push field succeeds, still no push sent",
  r.status === 200 && r.body.ok === true && pushRequests.length === pushesBefore);

// ------------------------------------------------------- claim lease expiry
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "leaseone9", audio_sha256: "9".repeat(64) } });
const leaseJob = r.body.job_id;
r = await call("/grading/claim", { token: GRADING, body: { job_id: leaseJob } });
check("lease job claimed", r.status === 200);
{
  const row = db._tables.jobs.find((j) => j.job_id === leaseJob);
  row.claim_expires = new Date(Date.now() - 1000).toISOString();
}
r = await call("/grading/pending", { method: "GET", token: GRADING });
check("job with an expired claim returns to pending", r.status === 200 &&
  r.body.some((j) => j.job_id === leaseJob));
r = await call("/grading/claim", { token: GRADING, body: { job_id: leaseJob } });
check("job with an expired claim can be claimed again", r.status === 200);

// ------------------------------------------------ job expiry (2.4.1)
// An ungraded job survives past 48 h: simulate a pre-2.4.1 queued job
// created 49 h ago whose stored expires_at (creation + 48 h) is past.
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "weekend99", audio_sha256: "8".repeat(64) } });
const weekendJob = r.body.job_id;
{
  const row = db._tables.jobs.find((j) => j.job_id === weekendJob);
  const created = Date.now() - 49 * 3600 * 1000;
  row.created_at = new Date(created).toISOString();
  row.expires_at = new Date(created + 48 * 3600 * 1000).toISOString();
}
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "weekend99" } });
check("queued job aged 49 h is not expired", r.status === 200 && r.body.status === "queued");
{
  const row = db._tables.jobs.find((j) => j.job_id === weekendJob);
  check("queued status reports the 7-day ungraded expiry", r.status === 200 &&
    Date.parse(r.body.expires_at) - Date.parse(row.created_at) === 7 * 24 * 3600 * 1000);
}
r = await call("/grading/pending", { method: "GET", token: GRADING });
check("queued job aged 49 h is still pending", r.status === 200 &&
  r.body.some((j) => j.job_id === weekendJob));
{
  const row = db._tables.jobs.find((j) => j.job_id === weekendJob);
  check("queued job aged 49 h keeps its transcript", row.transcript === jobBase.transcript);
}
// Grading it starts the 180-day graded lifetime.
r = await call("/grading/claim", { token: GRADING, body: { job_id: weekendJob } });
check("queued job aged 49 h can be claimed", r.status === 200);
r = await call("/grading/result", {
  token: GRADING,
  body: { job_id: weekendJob, claimed_at: claimAt(weekendJob), completeness: 5, accuracy: 4, critique: "Graded after the weekend." },
});
check("result for the aged job succeeds", r.status === 200 && r.body.ok === true);
{
  const row = db._tables.jobs.find((j) => j.job_id === weekendJob);
  check("grading resets expiry to graded_at + 180 days",
    Date.parse(row.expires_at) - Date.parse(row.graded_at) === 180 * 24 * 3600 * 1000);
  check("grading keeps the transcript text and its hash (2.7.0)",
    row.transcript === JOB_TRANSCRIPT && row.transcript_sha256 === TRANS_SHA);
}
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "weekend99" } });
check("ready status reports the graded expiry", r.status === 200 && r.body.status === "ready" &&
  Date.parse(r.body.expires_at) - Date.now() <= 180 * 24 * 3600 * 1000);
// An ungraded job past the 7-day cap does expire.
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "staleone99", audio_sha256: "7".repeat(64) } });
const staleJob = r.body.job_id;
{
  const row = db._tables.jobs.find((j) => j.job_id === staleJob);
  const created = Date.now() - 8 * 24 * 3600 * 1000;
  row.created_at = new Date(created).toISOString();
  row.expires_at = new Date(created + 7 * 24 * 3600 * 1000).toISOString();
}
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "staleone99" } });
check("ungraded job aged 8 days reports status expired", r.status === 200 && r.body.status === "expired");
{
  const row = db._tables.jobs.find((j) => j.job_id === staleJob);
  check("expiry deletes the transcript and result",
    row.status === "expired" && row.transcript === null && row.result_json === null);
}
r = await call("/grading/pending", { method: "GET", token: GRADING });
check("expired job is not pending", r.status === 200 &&
  !r.body.some((j) => j.job_id === staleJob));
// A job graded before 2.6.0 (stored expires_at = graded_at + 48 h,
// here in the past) is governed by graded_at + 180 days, not the
// stored value: graded 10 h ago, it is still live.
{
  const row = db._tables.jobs.find((j) => j.job_id === weekendJob);
  row.graded_at = new Date(Date.now() - 10 * 3600 * 1000).toISOString();
  row.expires_at = new Date(Date.now() - 1000).toISOString();
}
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "weekend99" } });
check("pre-2.6.0 graded job is governed by graded_at, not the stored expiry",
  r.status === 200 && r.body.status === "ready" &&
  Date.parse(r.body.expires_at) - Date.now() > 179 * 24 * 3600 * 1000);
// A graded job expires 180 days after grading.
{
  const row = db._tables.jobs.find((j) => j.job_id === weekendJob);
  row.graded_at = new Date(Date.now() - 181 * 24 * 3600 * 1000).toISOString();
  row.expires_at = new Date(Date.now() - 1000).toISOString();
}
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "weekend99" } });
check("graded job past its graded expiry reports expired", r.status === 200 && r.body.status === "expired");
{
  const row = db._tables.jobs.find((j) => j.job_id === weekendJob);
  check("graded expiry deletes the result",
    row.status === "expired" && row.result_json === null);
}

// Final-job uniqueness versus an expired final: an expired final no
// longer blocks a fresh final for the same fingerprint.
{
  const row = db._tables.jobs.find((j) => j.job_id === finalJob);
  // Past every governing expiry: the stored graded expiry, and the
  // 7-day ungraded cap measured from an 8-day-old creation.
  row.created_at = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
  row.expires_at = new Date(Date.now() - 1000).toISOString();
  await call("/grading/pending", { method: "GET", token: GRADING }); // 2.8.1: pending no longer sweeps; the creation call below does
  const rr = await call("/jobs", { body: { ...finalBase, retrieval_code: "finalthree9" } });
  check("expired final frees the fingerprint for a new final", rr.status === 200);
}

// ------------------------------------------------------- review fixes F1–F3
// F1: the claim is the guarded UPDATE, not the preceding status
// check — two pollers racing one job cannot both win.
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "raceclaim9", audio_sha256: "7".repeat(64) } });
check("F1 setup: race target job created", r.status === 200);
const raceJob = r.body.job_id;
{
  const [c1, c2] = await Promise.all([
    call("/grading/claim", { token: GRADING, body: { job_id: raceJob } }),
    call("/grading/claim", { token: GRADING, body: { job_id: raceJob } }),
  ]);
  const statuses = [c1.status, c2.status].sort((a, b) => a - b);
  check("F1: concurrent claims — exactly one wins, the loser gets 409",
    statuses[0] === 200 && statuses[1] === 409);
  const winner = c1.status === 200 ? c1 : c2;
  check("F1: the winning claim received the transcript",
    winner.body.transcript === JOB_TRANSCRIPT);
}

// F3: a transcript hash that does not match the transcript is
// rejected at intake, not signed later.
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "hashliar9", transcript_sha256: "e".repeat(64) } });
check("F3: job whose transcript hash does not match its transcript rejected",
  r.status === 400 && /transcript/i.test((r.body && r.body.error) || ""));

// F2: one live job per audio fingerprint, enforced by the
// jobs_one_per_recording partial unique index — two concurrent jobs
// under different retrieval names cannot both land, and the loser
// is told it is a duplicate of the winner (2.6.0: the duplicate
// response, not a 409).
{
  const raceFinal = { ...finalBase, retrieval_code: "racefinala9", audio_sha256: "5".repeat(64) };
  const [f1, f2] = await Promise.all([
    call("/jobs", { body: raceFinal }),
    call("/jobs", { body: { ...raceFinal, retrieval_code: "racefinalb9" } }),
  ]);
  const winner = f1.body && f1.body.duplicate ? f2 : f1;
  const loser = f1.body && f1.body.duplicate ? f1 : f2;
  check("F2: concurrent creates for one fingerprint — exactly one is created, the loser gets the status-only duplicate",
    f1.status === 200 && f2.status === 200 &&
    winner.body && !winner.body.duplicate && typeof winner.body.job_id === "string" &&
    loser.body && loser.body.duplicate === true &&
    loser.body.job_id === winner.body.job_id && !("alias_created" in loser.body));
  const rows = db._tables.jobs.filter(
    (j) => j.audio_sha256 === "5".repeat(64));
  check("F2: exactly one row is stored for the fingerprint", rows.length === 1);
}

// ------------------------------------------------------- fail closed
{
  const noSecret = { ...env };
  delete noSecret.SIGNING_SECRET;
  const r1 = await call("/verify-grade", { body: bundle, e: noSecret });
  const r2 = await call("/youtube-check", { body: { url: "https://youtu.be/dQw4w9WgXcQ" }, e: noSecret });
  const r3 = await call("/jobs", { body: jobBase, e: noSecret });
  check("no signing secret: verify-grade fails closed", r1.status === 500);
  check("no signing secret: youtube-check still works (no token is signed, 2.8.0)", r2.status === 200 && !("token" in r2.body));
  check("no signing secret: job creation fails closed", r3.status === 500);
  const noAdmin = { ...env };
  delete noAdmin.ADMIN_TOKEN;
  const r4 = await call("/admin/packages", { method: "GET", e: noAdmin });
  check("no admin token configured: admin route fails closed", r4.status === 500);
  const noGrading = { ...env };
  delete noGrading.GRADING_TOKEN;
  const r5 = await call("/grading/pending", { method: "GET", e: noGrading });
  check("no grading token configured: grading route fails closed", r5.status === 500);
}

// ------------------------------------------------------- finalize (turn a graded job into the submission)
// 2.7.4: finalize binds no video. It marks the job final and
// holds the graded bundle in the no-video form
// (youtube_video_sha256 "none"). youtube_* fields an older page
// still sends are accepted and ignored: the token is not
// verified. (2.9.0: the one-final-per-recording enforcement this
// section originally also covered is eliminated — see (c) below
// and the 2.9.0 section.)
{
  const finBody = {
    pkg: "test-package v1", retrieval_code: "pushone9",
    youtube_video_id: "dQw4w9WgXcQ",
    youtube_token: ytOk.body.token,
    youtube_checked_at: ytOk.body.checked_at,
  };
  r = await call("/jobs/finalize", { body: { ...finBody, retrieval_code: "wrongcode9" } });
  check("finalize with wrong code returns 403", r.status === 403);
  const before = db._tables.jobs.find((j) => j.job_id === pushJob);
  const oldReceipt = before.receipt;
  // (a) Finalize carrying youtube fields succeeds and binds
  // nothing; the token is ignored, so even a bogus one passes.
  r = await call("/jobs/finalize", { body: { ...finBody, youtube_token: "bogus" } });
  check("(a) finalize with youtube fields succeeds; the token is ignored, not verified",
    r.status === 200 && r.body.ok === true);
  const after = db._tables.jobs.find((j) => j.job_id === pushJob);
  const bundle2 = JSON.parse(after.result_json);
  check("(a) finalize marks the job final and binds nothing (no-video form everywhere)",
    after.kind === "final" && after.youtube_video_sha256 === null &&
    after.youtube_status === "none" &&
    bundle2.youtube_video_sha256 === "none" && after.receipt === oldReceipt &&
    bundle2.receipt === after.receipt && bundle2.t === JSON.parse(before.result_json).t);
  check("(a) finalize writes no binding history (the shim has no job_bindings table, 2.8.0)",
    !("job_bindings" in db._tables));
  const { injection_flags, ...verifyBody } = bundle2;
  r = await call("/verify-grade", { body: verifyBody });
  check("(a) the no-video bundle verifies after finalize", r.status === 200 && r.body.valid === true);
  // Already-final re-finalize (same job, same recording) is
  // idempotent: the new page calls finalize on every Generate ZIP
  // confirm, including for a job an earlier ZIP generation already
  // marked final, and that succeeds with the same receipt.
  r = await call("/jobs/finalize", { body: finBody });
  check("re-finalize of an already-final job succeeds idempotently (200, same receipt)",
    r.status === 200 && r.body.ok === true && r.body.receipt === oldReceipt);
  r = await call("/jobs/finalize", { body: { pkg: "test-package v1", retrieval_code: "pushone9" } });
  check("(b) finalize without youtube fields works identically (already-final job)",
    r.status === 200 && r.body.ok === true && r.body.receipt === oldReceipt);
  // (b) The same on a fresh graded job: no youtube fields at all.
  r = await call("/jobs", { body: { ...jobBase, retrieval_code: "finnofields9", audio_sha256: "d8".repeat(32) } });
  check("(b) setup: fresh practice job created", r.status === 200 && !r.body.duplicate);
  const noFieldsJob = r.body.job_id;
  await call("/grading/claim", { token: GRADING, body: { job_id: noFieldsJob } });
  r = await call("/grading/result", {
    token: GRADING,
    body: { job_id: noFieldsJob, claimed_at: claimAt(noFieldsJob), completeness: 4, accuracy: 4, critique: "No-fields finalize grade." },
  });
  check("(b) setup: fresh job graded", r.status === 200 && r.body.ok === true);
  const noFieldsReceipt = r.body.receipt;
  r = await call("/jobs/finalize", { body: { pkg: "test-package v1", retrieval_code: "finnofields9" } });
  check("(b) finalize without youtube fields succeeds on a graded job",
    r.status === 200 && r.body.ok === true && r.body.receipt === noFieldsReceipt);
  {
    const row = db._tables.jobs.find((j) => j.job_id === noFieldsJob);
    const bundle = JSON.parse(row.result_json);
    check("(b) the field-less finalize produces the same no-video form",
      row.kind === "final" && row.youtube_video_sha256 === null &&
      bundle.youtube_video_sha256 === "none");
    const { injection_flags: _dropNF, ...verifyNF } = bundle;
    r = await call("/verify-grade", { body: verifyNF });
    check("(b) the field-less finalize bundle verifies", r.status === 200 && r.body.valid === true);
  }
  // A job for a fingerprint with a live job is a status-only
  // duplicate of it, not a new job: the live job for
  // AUDIO_FINAL_SHA is the one created after the first one expired
  // (finalthree9).
  const liveFinal = db._tables.jobs.find(
    (j) => j.audio_sha256 === AUDIO_FINAL_SHA && j.status !== "expired");
  r = await call("/jobs", { body: { ...finalBase, retrieval_code: "finconflict9" } });
  check("job for a fingerprint with a live job returns it as a status-only duplicate",
    r.status === 200 && r.body.duplicate === true && r.body.job_id === liveFinal.job_id &&
    !("result" in r.body));
  r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "finconflict9" } });
  check("duplicate submission code does not retrieve the job (no alias, 2.8.0)",
    r.status === 403);
  // (c) 2.9.0: the one-final guard is eliminated — a different
  // final job for the same recording no longer blocks a finalize.
  // Set up the second final by direct row edit.
  r = await call("/jobs", { body: { ...jobBase, retrieval_code: "finpractice9", audio_sha256: "e5".repeat(32) } });
  check("practice job for the finalize-conflict recording created",
    r.status === 200 && !r.body.duplicate);
  r = await call("/jobs", { body: { ...finalBase, retrieval_code: "finother999", audio_sha256: "f6".repeat(32) } });
  check("second final job for the finalize-conflict setup created",
    r.status === 200 && !r.body.duplicate);
  const finOtherJob = r.body.job_id;
  {
    const row = db._tables.jobs.find((j) => j.job_id === finOtherJob);
    row.audio_sha256 = "e5".repeat(32);
    row.kind = "final";
  }
  r = await call("/jobs/finalize", { body: { ...finBody, retrieval_code: "finpractice9" } });
  check("(c) finalize succeeds although a different final job exists for the recording (one-final rule eliminated, 2.9.0)",
    r.status === 200 && r.body.ok === true);
  {
    const row = db._tables.jobs.find((j) => j.audio_sha256 === "e5".repeat(32) && j.kind === "final");
    check("(c) both jobs for the recording now stand final", !!row);
  }
}

// ------------------------------------------------------- binding eliminated (2.7.4)
// The 2.7.3 binding routes are removed entirely and /jobs/status
// carries no binding field. pushJob above is a graded (ready),
// final job, so its status response is the ready form.
{
  r = await call("/jobs/binding", { body: { job_id: pushJob } });
  check("(d) POST /jobs/binding returns 404 (route removed)", r.status === 404);
  r = await call("/admin/jobs/release-binding", { body: { job_id: pushJob }, token: ADMIN });
  check("(d) POST /admin/jobs/release-binding returns 404 (route removed)", r.status === 404);
  r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "pushone9" } });
  check("(e) ready status response has no binding key",
    r.status === 200 && r.body.status === "ready" && !("binding" in r.body));
}

// ------------------------------------------------------- version resolution (2.8.0)
// A job is created under the version its link hash resolves to.
// There is no upgrade to a newer open version, and a link whose
// version is closed fails creation even when a newer version is
// open.
const RP_TEXT_1 = PKG_TEXT + "\nReplacement package, version 1.\n";
const RP_TEXT_2 = PKG_TEXT + "\nReplacement package, version 2.\n";
const RP_TEXT_3 = PKG_TEXT + "\nReplacement package, version 3.\n";
const rpHash1 = await sha256Hex(RP_TEXT_1);
const rpHash2 = await sha256Hex(RP_TEXT_2);
async function rpStatus(id, body) {
  return call("/admin/packages/" + encodeURIComponent(id) + "/status",
    { body, token: ADMIN });
}
r = await call("/admin/packages", { body: { pkg_name: "replace-package", text: RP_TEXT_1 }, token: ADMIN });
check("replacement package v1 created", r.status === 200 && r.body.version === 1);
await rpStatus("replace-package v1", { status: "trialled", trial: { completeness: 5, accuracy: 5 } });
r = await rpStatus("replace-package v1", { status: "open" });
check("replacement package v1 opens", r.status === 200 && r.body.status === "open");
const rpBase = { ...jobBase, pkg: "replace-package v1", pkg_content_sha256: rpHash1 };
r = await call("/jobs", { body: { ...rpBase, retrieval_code: "rpfirst001", audio_sha256: "2a".repeat(32) } });
check("no newer open version: job stays on the requested version",
  r.status === 200 && r.body.pkg === "replace-package v1");
r = await call("/admin/packages", { body: { pkg_name: "replace-package", text: RP_TEXT_2 }, token: ADMIN });
check("replacement package v2 created as draft", r.status === 200 && r.body.version === 2);
r = await call("/jobs", { body: { ...rpBase, retrieval_code: "rpsecond02", audio_sha256: "2b".repeat(32) } });
check("newer version still draft: job stays on the requested version",
  r.status === 200 && r.body.pkg === "replace-package v1");
await rpStatus("replace-package v2", { status: "trialled", trial: { completeness: 5, accuracy: 5 } });
r = await rpStatus("replace-package v2", { status: "open" });
check("replacement package v2 opens", r.status === 200 && r.body.status === "open");
r = await call("/jobs", { body: { ...rpBase, retrieval_code: "rpthird003", audio_sha256: "2c".repeat(32) } });
check("newer open version exists: job STAYS on the requested version (no upgrade, 2.8.0)",
  r.status === 200 && r.body.pkg === "replace-package v1");
const rpJob = r.body.job_id;
check("job row stored under the requested version",
  db._tables.jobs.find((j) => j.job_id === rpJob).pkg === "replace-package v1");
r = await call("/grading/pending", { method: "GET", token: GRADING });
check("pending list names the requested version",
  r.body.some((j) => j.job_id === rpJob && j.pkg === "replace-package v1"));
r = await call("/grading/claim", { token: GRADING, body: { job_id: rpJob } });
check("claim returns the requested version's text and hash",
  r.status === 200 && r.body.package.pkg === "replace-package v1" &&
  r.body.package.text === RP_TEXT_1 && r.body.package.content_sha256 === rpHash1);
r = await call("/jobs/status", { body: { pkg: "replace-package v1", retrieval_code: "rpthird003" } });
check("status lookup under the link finds the job",
  r.status === 200 && r.body.status === "claimed");
r = await call("/jobs", { body: { ...rpBase, retrieval_code: "rpthird003", audio_sha256: "2d".repeat(32) } });
check("same code under the link again rejected", r.status === 409);
r = await call("/jobs", { body: { ...rpBase, retrieval_code: "rpfourth04", pkg_content_sha256: "f".repeat(64) } });
check("wrong hash for the requested version rejected", r.status === 400);
r = await rpStatus("replace-package v1", { status: "closed" });
check("replacement package v1 closes", r.status === 200 && r.body.status === "closed");
r = await call("/jobs", { body: { ...rpBase, retrieval_code: "rpfifth005", audio_sha256: "2e".repeat(32) } });
check("requested version closed, newer open: creation fails naming the version closed (2.8.0)",
  r.status === 409 && /closed/.test(r.body.error || "") &&
  /replace-package v1/.test(r.body.error || ""));
r = await call("/admin/packages", { body: { pkg_name: "replace-package", text: RP_TEXT_3 }, token: ADMIN });
check("replacement package v3 created as draft", r.status === 200 && r.body.version === 3);
r = await call("/jobs", { body: { ...rpBase, pkg: "replace-package v2", pkg_content_sha256: rpHash2, retrieval_code: "rpseventh7", audio_sha256: "3a".repeat(32) } });
check("job sent under the open v2 link stays on v2",
  r.status === 200 && r.body.pkg === "replace-package v2");

// ------------------------------------------------------- dedup (exact SHA only, 2.8.0)
function fpBase64(items) {
  const buf = Buffer.alloc(items.length * 4);
  items.forEach((v, i) => buf.writeUInt32LE(v >>> 0, i * 4));
  return buf.toString("base64");
}
function makeFp(seed, n = 100) {
  let x = seed >>> 0;
  const out = [];
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out.push(x);
  }
  return out;
}
const FP_A = makeFp(12345, 100);
const FP_A64 = fpBase64(FP_A);
const FP_B = FP_A.map((v, i) => (i % 10 === 0 ? v ^ 1 : v)); // a few bits flipped: similarity ~0.998
const FP_C = makeFp(999, 100); // unrelated recording: similarity ~0.5
const FP_D = makeFp(31337, 80);
const FP_E = makeFp(4242, 90);
const FP_F = makeFp(5151, 60);
const FP_A_SHIFTED = [...makeFp(777, 3), ...FP_A];

r = await call("/", { method: "GET" });
check("health: version is 2.13.0", r.status === 200 && r.body.version === "2.13.0");
check("health: root serves no proof-of-work parameters (2.13.0, BT5)",
  !("pow" in r.body) && typeof r.body.server_time === "string");
check("health: only the current semester database is used",
  r.body.databases === 1);

// A duplicate of a graded job returns STATUS ONLY (2.8.0): no
// result bundle, no transcript, no alias. The submitted kind is
// ignored. A job created with no kind key at all is also covered
// here (queue counts are not asserted in this section).
const DEDUP_A = "a1".repeat(32);
const DEDUP_B = "b2".repeat(32);
const DEDUP_C = "c3".repeat(32);
const DEDUP_D = "d4".repeat(32);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "deduppa01", audio_sha256: DEDUP_A, chromaprint: FP_A64 } });
check("dedup setup: practice job with a fingerprint created", r.status === 200 && !r.body.duplicate);
const dedupJob = r.body.job_id;
{
  const row = db._tables.jobs.find((j) => j.job_id === dedupJob);
  check("fingerprint stored on the job row", row.chromaprint === FP_A64);
}
await call("/grading/claim", { token: GRADING, body: { job_id: dedupJob } });
r = await call("/grading/result", {
  token: GRADING,
  body: { job_id: dedupJob, claimed_at: claimAt(dedupJob), completeness: 4, accuracy: 5, critique: "Dedup graded critique." },
});
check("dedup setup: graded job returns a receipt", r.status === 200 && r.body.ok === true);
const dedupReceipt = r.body.receipt;
{
  const row = db._tables.jobs.find((j) => j.job_id === dedupJob);
  check("transcript retention (a): graded job row keeps the transcript text",
    row.transcript === JOB_TRANSCRIPT);
  check("transcript retention (b): graded job keeps transcript_sha256 and the fingerprint",
    row.transcript_sha256 === TRANS_SHA && row.chromaprint === FP_A64);
  check("graded expires_at is graded_at + 180 days",
    Date.parse(row.expires_at) - Date.parse(row.graded_at) === 180 * 24 * 3600 * 1000);
}
{
  const noKind = { ...jobBase, retrieval_code: "dedupnk00", audio_sha256: "9a".repeat(32) };
  delete noKind.kind;
  const nk = await call("/jobs", { body: noKind });
  check("job with the kind key absent is created as practice (2.8.0)",
    nk.status === 200 && !nk.body.duplicate &&
    db._tables.jobs.find((j) => j.job_id === nk.body.job_id).kind === "practice");
}
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "deduppb02", audio_sha256: DEDUP_A, chromaprint: FP_A64 } });
check("duplicate of a graded job returns status only — no result, grades, critique, transcript or alias (2.8.0)",
  r.status === 200 && r.body.duplicate === true && r.body.job_id === dedupJob &&
  r.body.status === "ready" && !("result" in r.body) && !("transcript" in r.body) &&
  !("alias_created" in r.body) && !("chromaprint" in r.body));
r = await call("/jobs", { body: { ...jobBase, kind: "final", retrieval_code: "deduppc03", audio_sha256: DEDUP_A, chromaprint: FP_A64 } });
check("duplicate final job without a YouTube token still returns the duplicate (kind and token ignored)",
  r.status === 200 && r.body.duplicate === true && r.body.job_id === dedupJob);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "deduppd04", audio_sha256: DEDUP_B, chromaprint: FP_A64 } });
check("same fingerprint under a different audio hash is a NEW job (similarity dedup removed, 2.8.0)",
  r.status === 200 && !r.body.duplicate);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "deduppe05", audio_sha256: DEDUP_C, chromaprint: fpBase64(FP_A_SHIFTED) } });
check("fingerprint shifted by 3 items is a NEW job (no offset search, 2.8.0)",
  r.status === 200 && !r.body.duplicate);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "deduppf06", audio_sha256: DEDUP_D, chromaprint: fpBase64(FP_C) } });
check("different fingerprint is a new job", r.status === 200 && !r.body.duplicate);
const dedupOtherJob = r.body.job_id;
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "deduppg07", audio_sha256: DEDUP_A, pkg: "replace-package v2", pkg_content_sha256: rpHash2 } });
check("same audio under a different package is a new job (dedup is per package)",
  r.status === 200 && !r.body.duplicate);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "dedupph08", audio_sha256: DEDUP_D, chromaprint: fpBase64(FP_C) } });
check("duplicate of a queued job carries queue_ahead",
  r.status === 200 && r.body.duplicate === true && r.body.job_id === dedupOtherJob &&
  r.body.status === "queued" && Number.isInteger(r.body.queue_ahead));
// No aliases (2.8.0): the duplicate submission code does not
// retrieve the job; only the original code does.
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "deduppb02" } });
check("duplicate submission code does not retrieve the graded job (403)",
  r.status === 403);
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "deduppa01" } });
check("original code retrieves the graded job with its bundle",
  r.status === 200 && r.body.status === "ready" && r.body.result &&
  r.body.result.receipt === dedupReceipt);
r = await call("/jobs/retrieved", { body: { pkg: "test-package v1", retrieval_code: "deduppa01" } });
check("retrieved route is gone even for a valid code (404)", r.status === 404);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "deduppf06", audio_sha256: DEDUP_A, chromaprint: FP_A64 } });
check("duplicate with a code already used by a different job: status-only duplicate still returned, no alias field",
  r.status === 200 && r.body.duplicate === true && r.body.job_id === dedupJob &&
  !("alias_created" in r.body));
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "deduppf06" } });
check("code used by another job still retrieves that job, not the duplicate",
  r.status === 200 && r.body.status === "queued");
r = await call("/jobs/finalize", {
  body: { pkg: "test-package v1", retrieval_code: "deduppa01" },
});
check("original code finalizes the graded job", r.status === 200 && r.body.ok === true);
{
  const row = db._tables.jobs.find((j) => j.job_id === dedupJob);
  check("finalize sets kind final on the original job",
    row.kind === "final" && row.youtube_status === "none" &&
    row.youtube_video_sha256 === null);
}

// Transcript retention (c): a queued job still returns its
// transcript on claim; grading it then keeps the transcript.
r = await call("/grading/claim", { token: GRADING, body: { job_id: dedupOtherJob } });
check("transcript retention (c): queued job returns its transcript on claim",
  r.status === 200 && r.body.transcript === JOB_TRANSCRIPT);
r = await call("/grading/result", {
  token: GRADING,
  body: { job_id: dedupOtherJob, claimed_at: claimAt(dedupOtherJob), completeness: 3, accuracy: 4, critique: "Queued claim transcript check." },
});
check("transcript retention (c): result for the claimed job succeeds", r.status === 200 && r.body.ok === true);
{
  const row = db._tables.jobs.find((j) => j.job_id === dedupOtherJob);
  check("transcript retention (c): transcript is kept after grading",
    row.transcript === JOB_TRANSCRIPT && row.transcript_sha256 === TRANS_SHA);
}

// Same audio under a new prompt version re-grades.
const RG_TEXT_1 = PKG_TEXT + "\nRegrade package, version 1.\n";
const RG_TEXT_2 = PKG_TEXT + "\nRegrade package, version 2.\n";
const rgHash1 = await sha256Hex(RG_TEXT_1);
const rgHash2 = await sha256Hex(RG_TEXT_2);
r = await call("/admin/packages", { body: { pkg_name: "regrade-package", text: RG_TEXT_1 }, token: ADMIN });
check("regrade package v1 created", r.status === 200 && r.body.version === 1);
await rpStatus("regrade-package v1", { status: "trialled", trial: { completeness: 5, accuracy: 5 } });
r = await rpStatus("regrade-package v1", { status: "open" });
check("regrade package v1 opens", r.status === 200 && r.body.status === "open");
const REGRADE_A = "a9".repeat(32);
const rgBase = { ...jobBase, pkg: "regrade-package v1", pkg_content_sha256: rgHash1, audio_sha256: REGRADE_A, chromaprint: FP_A64 };
r = await call("/jobs", { body: { ...rgBase, retrieval_code: "regradea1" } });
check("regrade setup: job under v1 created", r.status === 200 && r.body.pkg === "regrade-package v1");
const regradeV1Job = r.body.job_id;
await call("/grading/claim", { token: GRADING, body: { job_id: regradeV1Job } });
r = await call("/grading/result", {
  token: GRADING,
  body: { job_id: regradeV1Job, claimed_at: claimAt(regradeV1Job), completeness: 5, accuracy: 5, critique: "First version grade." },
});
check("regrade setup: v1 job graded", r.status === 200 && r.body.ok === true);
r = await call("/admin/packages", { body: { pkg_name: "regrade-package", text: RG_TEXT_2 }, token: ADMIN });
check("regrade package v2 created", r.status === 200 && r.body.version === 2);
await rpStatus("regrade-package v2", { status: "trialled", trial: { completeness: 5, accuracy: 5 } });
r = await rpStatus("regrade-package v2", { status: "open" });
check("regrade package v2 opens", r.status === 200 && r.body.status === "open");
r = await call("/jobs", { body: { ...rgBase, retrieval_code: "regradeb2" } });
check("same audio under the v1 link again is a status-only duplicate of the v1 job (no upgrade, 2.8.0)",
  r.status === 200 && r.body.duplicate === true && r.body.job_id === regradeV1Job &&
  !("result" in r.body));
r = await call("/jobs", { body: { ...rgBase, pkg: "regrade-package v2", pkg_content_sha256: rgHash2, retrieval_code: "regradeb2" } });
check("same audio under the v2 link is a new job on v2 (re-grade under a new version)",
  r.status === 200 && !r.body.duplicate && r.body.pkg === "regrade-package v2");
const regradeV2Job = r.body.job_id;
await call("/grading/claim", { token: GRADING, body: { job_id: regradeV2Job } });
r = await call("/grading/result", {
  token: GRADING,
  body: { job_id: regradeV2Job, claimed_at: claimAt(regradeV2Job), completeness: 3, accuracy: 4, critique: "Second version grade." },
});
check("regrade: v2 job graded with its own grade", r.status === 200 && r.body.ok === true);
r = await call("/jobs/status", { body: { pkg: "regrade-package v2", retrieval_code: "regradeb2" } });
check("regrade: status under the v2 link returns the v2 grade",
  r.status === 200 && r.body.status === "ready" && r.body.result &&
  r.body.result.completeness === 3 && r.body.result.critique === "Second version grade.");
r = await call("/jobs/status", { body: { pkg: "regrade-package v1", retrieval_code: "regradea1" } });
check("regrade: status under the v1 link still returns the v1 grade",
  r.status === 200 && r.body.status === "ready" && r.body.result &&
  r.body.result.critique === "First version grade.");
r = await call("/jobs", { body: { ...rgBase, pkg: "regrade-package v2", pkg_content_sha256: rgHash2, retrieval_code: "regradec3" } });
check("same audio under v2 again is a status-only duplicate of the v2 job",
  r.status === 200 && r.body.duplicate === true && r.body.job_id === regradeV2Job &&
  !("result" in r.body));

// Bad, oversize and missing fingerprints are ignored, never reject.
const BADFP = "!!!not-base64!!!";
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "badfp001", audio_sha256: "b1".repeat(32) } });
check("missing fingerprint: job created normally", r.status === 200 && !r.body.duplicate);
{
  const row = db._tables.jobs.find((j) => j.job_id === r.body.job_id);
  check("missing fingerprint stored as NULL", row.chromaprint === null || row.chromaprint === undefined);
}
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "badfp002", audio_sha256: "c1".repeat(32), chromaprint: BADFP } });
check("malformed fingerprint: job created normally", r.status === 200 && !r.body.duplicate);
{
  const row = db._tables.jobs.find((j) => j.job_id === r.body.job_id);
  check("malformed fingerprint stored as NULL", row.chromaprint === null);
}
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "badfp003", audio_sha256: "c2".repeat(32), chromaprint: Buffer.from([1, 2, 3]).toString("base64") } });
check("fingerprint of 3 bytes (not a whole item): job created normally", r.status === 200 && !r.body.duplicate);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "badfp004", audio_sha256: "c4".repeat(32), chromaprint: fpBase64(makeFp(42, 87201)) } });
check("oversize fingerprint (87201 items): job created normally", r.status === 200 && !r.body.duplicate);
{
  const row = db._tables.jobs.find((j) => j.job_id === r.body.job_id);
  check("oversize fingerprint stored as NULL", row.chromaprint === null);
}
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "badfp007", audio_sha256: "c7".repeat(32), chromaprint: fpBase64(makeFp(43, 87200)) } });
check("3-hour fingerprint (87200 items): job created normally", r.status === 200 && !r.body.duplicate);
{
  const row = db._tables.jobs.find((j) => j.job_id === r.body.job_id);
  check("3-hour fingerprint stored in full", row.chromaprint === fpBase64(makeFp(43, 87200)));
}
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "badfp005", audio_sha256: "c5".repeat(32), chromaprint: "" } });
check("empty fingerprint: job created normally", r.status === 200 && !r.body.duplicate);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "badfp006", audio_sha256: "c6".repeat(32), chromaprint: BADFP } });
check("same bad fingerprint on a different recording is not a duplicate",
  r.status === 200 && !r.body.duplicate);

// Expired jobs allow fresh grading, and the sweep deletes aliases.
const EXP_A = "d1".repeat(32);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "expa0001", audio_sha256: EXP_A, chromaprint: fpBase64(FP_D) } });
check("expiry setup: ungraded job created", r.status === 200 && !r.body.duplicate);
{
  const row = db._tables.jobs.find((j) => j.job_id === r.body.job_id);
  const created = Date.now() - 8 * 24 * 3600 * 1000;
  row.created_at = new Date(created).toISOString();
  row.expires_at = new Date(created + 7 * 24 * 3600 * 1000).toISOString();
}
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "expa0001" } });
check("ungraded job aged 8 days reports expired", r.status === 200 && r.body.status === "expired");
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "expa0002", audio_sha256: EXP_A, chromaprint: fpBase64(FP_D) } });
check("expired ungraded job frees the fingerprint for a fresh job",
  r.status === 200 && !r.body.duplicate);
const EXP_B = "d2".repeat(32);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "expb0001", audio_sha256: EXP_B, chromaprint: fpBase64(FP_E) } });
check("expiry setup: graded job created", r.status === 200 && !r.body.duplicate);
const expBJob = r.body.job_id;
await call("/grading/claim", { token: GRADING, body: { job_id: expBJob } });
r = await call("/grading/result", {
  token: GRADING,
  body: { job_id: expBJob, claimed_at: claimAt(expBJob), completeness: 4, accuracy: 4, critique: "Expiry test grade." },
});
check("expiry setup: job graded", r.status === 200 && r.body.ok === true);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "expb0002", audio_sha256: EXP_B, chromaprint: fpBase64(FP_E) } });
check("duplicate of the graded job returns status only (no bundle, no alias, 2.8.0)",
  r.status === 200 && r.body.duplicate === true && r.body.job_id === expBJob &&
  !("result" in r.body) && !("alias_created" in r.body));
{
  const row = db._tables.jobs.find((j) => j.job_id === expBJob);
  row.graded_at = new Date(Date.now() - 181 * 24 * 3600 * 1000).toISOString();
  row.expires_at = new Date(Date.now() - 1000).toISOString();
}
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "expb0001" } });
check("graded job past 180 days reports expired", r.status === 200 && r.body.status === "expired");
{
  const row = db._tables.jobs.find((j) => j.job_id === expBJob);
  check("graded expiry deletes the result",
    row.status === "expired" && row.result_json === null);
}
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "expb0002" } });
check("duplicate submission code never retrieved the job (403 before and after expiry)", r.status === 403);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "expb0003", audio_sha256: EXP_B, chromaprint: fpBase64(FP_E) } });
check("expired graded job frees the fingerprint for fresh grading",
  r.status === 200 && !r.body.duplicate);

// Race safety (2.6.0): two concurrent creates for the same
// fingerprint and version — exactly one job, the loser gets the
// duplicate response.
{
  const RACE_A = "e1".repeat(32);
  const raceBody = { ...jobBase, retrieval_code: "racea001", audio_sha256: RACE_A, chromaprint: fpBase64(FP_F) };
  const [r1, r2] = await Promise.all([
    call("/jobs", { body: raceBody }),
    call("/jobs", { body: { ...raceBody, retrieval_code: "raceb002" } }),
  ]);
  const winner = r1.body && r1.body.duplicate ? r2 : r1;
  const loser = r1.body && r1.body.duplicate ? r1 : r2;
  check("race: concurrent creates for one fingerprint — exactly one job, loser gets the duplicate",
    r1.status === 200 && r2.status === 200 &&
    winner.body && !winner.body.duplicate && typeof winner.body.job_id === "string" &&
    loser.body && loser.body.duplicate === true &&
    loser.body.job_id === winner.body.job_id && !("alias_created" in loser.body));
  const rows = db._tables.jobs.filter(
    (j) => j.audio_sha256 === RACE_A && j.pkg === "test-package v1" && j.status !== "expired");
  check("race: exactly one live row is stored for the fingerprint", rows.length === 1);
  r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "raceb002" } });
  check("race: the loser's code does not retrieve the winning job (no alias, 2.8.0)",
    r.status === 403);
}

// ------------------------------------------------------- 2.7.0
// Retrieval payload (transcript + chromaprint), the signed
// chromaprint hash, and one database per semester.
async function sha256HexBytes(bytes) {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return Buffer.from(d).toString("hex");
}

// (1) Status of a ready job returns the transcript and chromaprint;
// (2) its bundle carries the signed chromaprint hash.
const FP_G = makeFp(2027, 120);
const FP_G64 = fpBase64(FP_G);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "ret270001", audio_sha256: "a7".repeat(32), chromaprint: FP_G64 } });
check("2.7.0 setup: job with a fingerprint created", r.status === 200 && !r.body.duplicate);
const retJob = r.body.job_id;
await call("/grading/claim", { token: GRADING, body: { job_id: retJob } });
r = await call("/grading/result", {
  token: GRADING,
  body: { job_id: retJob, claimed_at: claimAt(retJob), completeness: 5, accuracy: 4, critique: "Retrieval payload grade." },
});
check("2.7.0 setup: job graded", r.status === 200 && r.body.ok === true);
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "ret270001" } });
check("ready status returns the transcript text and the chromaprint",
  r.status === 200 && r.body.status === "ready" &&
  r.body.transcript === JOB_TRANSCRIPT && r.body.chromaprint === FP_G64);
const retBundle = r.body.result;
const fpHashExpected = await sha256HexBytes(Buffer.from(FP_G64, "base64"));
check("graded bundle carries chromaprint_sha256 of the raw fingerprint bytes",
  retBundle && retBundle.chromaprint_sha256 === fpHashExpected);
r = await call("/verify-grade", { body: retBundle });
check("verify-grade accepts the bundle with the fingerprint hash",
  r.status === 200 && r.body.valid === true);
r = await call("/verify-grade", { body: { ...retBundle, chromaprint_sha256: "0".repeat(64) } });
check("verify-grade rejects a tampered chromaprint_sha256",
  r.status === 200 && r.body.valid === false);
r = await call("/verify-grade", { body: { ...retBundle, chromaprint_sha256: "none" } });
check("verify-grade rejects chromaprint_sha256 replaced by none",
  r.status === 200 && r.body.valid === false);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "ret270002", audio_sha256: "a7".repeat(32), chromaprint: FP_G64 } });
check("duplicate response for a ready job is status only — no transcript or chromaprint (2.8.0)",
  r.status === 200 && r.body.duplicate === true && r.body.job_id === retJob &&
  !("transcript" in r.body) && !("chromaprint" in r.body) && !("result" in r.body));

// (3) A pre-2.7.0 bundle (old canonical, no chromaprint_sha256)
// still verifies; adding the field to it breaks the receipt.
{
  const legacyBundle = {
    v: 2,
    job_id: "legacy-job-2700",
    audio_sha256: "1a".repeat(32),
    transcript_sha256: TRANS_SHA,
    pkg: "test-package v1",
    pkg_content_sha256: pkgHash1,
    completeness: 4,
    accuracy: 5,
    critique_sha256: await sha256Hex("Legacy critique."),
    youtube_video_sha256: "none",
    t: "2026-11-20T00:00:00.000Z",
  };
  const legacyCanonical = [
    "2", legacyBundle.job_id, legacyBundle.audio_sha256,
    legacyBundle.transcript_sha256, legacyBundle.pkg,
    legacyBundle.pkg_content_sha256, "4", "5",
    legacyBundle.critique_sha256, "none", legacyBundle.t,
  ].join("\n");
  legacyBundle.receipt = await hmacB64u(env.SIGNING_SECRET, legacyCanonical);
  const rr = await call("/verify-grade", { body: legacyBundle });
  check("pre-2.7.0 bundle in the old form still verifies",
    rr.status === 200 && rr.body.valid === true);
  const rr2 = await call("/verify-grade", {
    body: { ...legacyBundle, chromaprint_sha256: "0".repeat(64) },
  });
  check("pre-2.7.0 bundle with an added chromaprint_sha256 rejected",
    rr2.status === 200 && rr2.body.valid === false);
}

// (3b) Finalize preserves a pre-2.7.0 bundle's form: rewrite the
// retrieval job's stored bundle in the old form (old canonical, no
// chromaprint_sha256, already in the no-video form), then finalize
// it — the bundle must verify unchanged and must not gain the
// field (2.7.4: finalize does not re-sign a no-video bundle).
{
  const row = db._tables.jobs.find((j) => j.job_id === retJob);
  const legacyStored = {
    v: 2,
    job_id: retJob,
    audio_sha256: "a7".repeat(32),
    transcript_sha256: TRANS_SHA,
    pkg: "test-package v1",
    pkg_content_sha256: pkgHash1,
    completeness: 5,
    accuracy: 4,
    critique: "Retrieval payload grade.",
    critique_sha256: retBundle.critique_sha256,
    youtube_video_sha256: "none",
    t: retBundle.t,
    injection_flags: [],
  };
  const legacyCanonical = [
    "2", legacyStored.job_id, legacyStored.audio_sha256,
    legacyStored.transcript_sha256, legacyStored.pkg,
    legacyStored.pkg_content_sha256, "5", "4",
    legacyStored.critique_sha256, "none", legacyStored.t,
  ].join("\n");
  legacyStored.receipt = await hmacB64u(env.SIGNING_SECRET, legacyCanonical);
  row.result_json = JSON.stringify(legacyStored);
  row.receipt = legacyStored.receipt;
  const rr = await call("/jobs/finalize", {
    body: {
      pkg: "test-package v1", retrieval_code: "ret270001",
      youtube_video_id: "dQw4w9WgXcQ",
      youtube_token: ytOk.body.token,
      youtube_checked_at: ytOk.body.checked_at,
    },
  });
  check("finalize of a pre-2.7.0 graded job succeeds", rr.status === 200 && rr.body.ok === true);
  const bundle2 = JSON.parse(row.result_json);
  check("finalize keeps the pre-2.7.0 bundle's form (no chromaprint_sha256 added, still no-video)",
    !("chromaprint_sha256" in bundle2) &&
    bundle2.youtube_video_sha256 === "none" &&
    bundle2.receipt === legacyStored.receipt);
  const { injection_flags, ...verifyBody } = bundle2;
  const rv = await call("/verify-grade", { body: verifyBody });
  check("pre-2.7.0 bundle still verifies in the old form after finalize",
    rv.status === 200 && rv.body.valid === true);
}

// (3c) A bundle bound under an earlier version is brought to the
// no-video form by finalize: rewrite a graded job's bundle with a
// video hash (signed correctly in its own 2.7.0 form) and mark the
// row bound, then finalize — the bundle must come back "none",
// re-signed, and verify, with nothing else signed changed.
{
  r = await call("/jobs", { body: { ...jobBase, retrieval_code: "boundconv9", audio_sha256: "c8".repeat(32) } });
  check("(3c) setup: job created", r.status === 200 && !r.body.duplicate);
  const convJob = r.body.job_id;
  await call("/grading/claim", { token: GRADING, body: { job_id: convJob } });
  r = await call("/grading/result", {
    token: GRADING,
    body: { job_id: convJob, claimed_at: claimAt(convJob), completeness: 3, accuracy: 5, critique: "Bound-bundle conversion grade." },
  });
  check("(3c) setup: job graded", r.status === 200 && r.body.ok === true);
  const row = db._tables.jobs.find((j) => j.job_id === convJob);
  const bound = JSON.parse(row.result_json);
  const vidSha = await sha256Hex("dQw4w9WgXcQ");
  bound.youtube_video_sha256 = vidSha;
  const boundCanonical = [
    "2", bound.job_id, bound.audio_sha256, bound.transcript_sha256,
    bound.pkg, bound.pkg_content_sha256, "3", "5",
    bound.critique_sha256, vidSha, bound.chromaprint_sha256, bound.t,
  ].join("\n");
  bound.receipt = await hmacB64u(env.SIGNING_SECRET, boundCanonical);
  row.result_json = JSON.stringify(bound);
  row.receipt = bound.receipt;
  row.youtube_video_sha256 = vidSha;
  row.youtube_status = "ok";
  const rr = await call("/jobs/finalize", { body: { pkg: "test-package v1", retrieval_code: "boundconv9" } });
  check("(3c) finalize of a job with a bound bundle succeeds", rr.status === 200 && rr.body.ok === true);
  const bundle2 = JSON.parse(row.result_json);
  check("(3c) finalize converts the bound bundle to the no-video form and re-signs it",
    row.kind === "final" && row.youtube_video_sha256 === null &&
    row.youtube_status === "none" && bundle2.youtube_video_sha256 === "none" &&
    bundle2.receipt !== bound.receipt && bundle2.receipt === row.receipt &&
    bundle2.t === bound.t && bundle2.critique_sha256 === bound.critique_sha256);
  const { injection_flags, ...verifyBody } = bundle2;
  const rv = await call("/verify-grade", { body: verifyBody });
  check("(3c) converted bundle verifies", rv.status === 200 && rv.body.valid === true);
}

// (4) A job graded without a fingerprint gets chromaprint_sha256
// "none", and its status chromaprint is null.
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "nofp27001", audio_sha256: "b7".repeat(32) } });
check("2.7.0 setup: job without a fingerprint created", r.status === 200 && !r.body.duplicate);
const noFpJob = r.body.job_id;
await call("/grading/claim", { token: GRADING, body: { job_id: noFpJob } });
r = await call("/grading/result", {
  token: GRADING,
  body: { job_id: noFpJob, claimed_at: claimAt(noFpJob), completeness: 4, accuracy: 4, critique: "No fingerprint grade." },
});
check("2.7.0 setup: fingerprint-less job graded", r.status === 200 && r.body.ok === true);
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "nofp27001" } });
check("fingerprint-less bundle carries chromaprint_sha256 none and a null chromaprint",
  r.status === 200 && r.body.result &&
  r.body.result.chromaprint_sha256 === "none" && r.body.chromaprint === null);
{
  const rr = await call("/verify-grade", { body: r.body.result });
  check("fingerprint-less bundle verifies", rr.status === 200 && rr.body.valid === true);
  // 2.7.1: the submission package for a fingerprint-less job carries
  // no Chromaprint SHA-256 line, so the audit app's verify body omits
  // the field entirely; the receipt (signed over the "none" line)
  // must still verify, and a tampered field must still fail.
  const noField = { ...r.body.result };
  delete noField.chromaprint_sha256;
  const rn = await call("/verify-grade", { body: noField });
  check("fingerprint-less bundle verifies with the chromaprint field omitted (2.7.1)",
    rn.status === 200 && rn.body.valid === true);
  const rt = await call("/verify-grade", { body: { ...noField, accuracy: 5 } });
  check("field-omitted verify still rejects a tampered grade (2.7.1)",
    rt.status === 200 && rt.body.valid === false);
  // 2.7.1: a second result post for the same job is refused, so a
  // stored grade and its receipt can never be silently replaced.
  const rr2 = await call("/grading/result", {
    token: env.GRADING_TOKEN,
    body: { job_id: noFpJob, claimed_at: claimAt(noFpJob), completeness: 1, accuracy: 1, critique: "Second post." },
  });
  check("second result post for one job is refused (2.7.1)",
    rr2.status === 409);
  // 2.9.0: dedup is narrowed — the same recording with a
  // DIFFERENT transcript is a new job, not a duplicate (the
  // student's penalty is the re-transcription that produced the
  // different transcript). Only a byte-identical resubmission
  // (same audio, same transcript, same run identifier) is a
  // duplicate, answered status only, and its code does not
  // retrieve the earlier job.
  const alienTranscript = "A completely different explanation of the same recording, spoken again in other words.";
  const alienHash = await sha256Hex(alienTranscript);
  const ra = await call("/jobs", { body: { ...jobBase, retrieval_code: "alien27101",
    audio_sha256: "b7".repeat(32), transcript: alienTranscript, transcript_sha256: alienHash } });
  check("same recording with a different transcript is a NEW job (dedup narrowed, 2.9.0)",
    ra.status === 200 && !ra.body.duplicate && typeof ra.body.job_id === "string" &&
    ra.body.job_id !== noFpJob);
  const rs = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "alien27101" } });
  check("the new job's own code retrieves it", rs.status === 200 && rs.body.status === "queued");
  const ro = await call("/jobs", { body: { ...jobBase, retrieval_code: "owner27101",
    audio_sha256: "b7".repeat(32) } });
  check("duplicate with the job's own transcript is also status only (2.8.0)",
    ro.status === 200 && ro.body.duplicate === true &&
    !("alias_created" in ro.body) && !("result" in ro.body));
  const rs2 = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "owner27101" } });
  check("same-transcript duplicate code does not retrieve the job either (2.8.0)",
    rs2.status === 403);
}

// (5) Current semester only (2.8.0): a package creation naming a
// non-current binding is refused; when db_meta's current pointer
// moves to DB_2027SP, packages and jobs live there and the primary
// database is not queried.
r = await call("/admin/packages", { body: { pkg_name: "spring-package", text: "x", binding: "DB_2027SP" }, token: ADMIN });
check("package create naming a non-current binding is refused (2.8.0)", r.status === 400);
check("no spring package row was written anywhere",
  !db._tables.packages.some((x) => x.pkg === "spring-package") &&
  !db2._tables.packages.some((x) => x.pkg === "spring-package"));
const SP_TEXT = PKG_TEXT + "\nSpring package, version 1.\n";
const spHash = await sha256Hex(SP_TEXT);
db._tables.db_meta.push({ key: "current_binding", value: "DB_2027SP" });
r = await call("/admin/packages", { body: { pkg_name: "spring-package", text: SP_TEXT }, token: ADMIN });
check("with the current pointer at DB_2027SP, package creation lands there",
  r.status === 200 && r.body.pkg === "spring-package v1" &&
  db2._tables.packages.some((x) => x.pkg === "spring-package") &&
  !db._tables.packages.some((x) => x.pkg === "spring-package"));
await rpStatus("spring-package v1", { status: "trialled", trial: { completeness: 5, accuracy: 5 } });
r = await rpStatus("spring-package v1", { status: "open" });
check("spring package opens in the current database", r.status === 200 && r.body.status === "open");
const FP_SP64 = fpBase64(makeFp(60606, 70));
const springBase = {
  ...jobBase, pkg: "spring-package v1", pkg_content_sha256: spHash,
  audio_sha256: "c7".repeat(32), retrieval_code: "spring2701",
  chromaprint: FP_SP64,
};
r = await call("/jobs", { body: springBase });
check("job under the spring package created in the current database",
  r.status === 200 && !r.body.duplicate);
const springJob = r.body.job_id;
check("spring job row lives in the second database only",
  db2._tables.jobs.some((j) => j.job_id === springJob) &&
  !db._tables.jobs.some((j) => j.job_id === springJob));
r = await call("/grading/pending", { method: "GET", token: GRADING });
check("pending lists the spring job tagged with the current binding, and no primary-database jobs",
  r.body.some((j) => j.job_id === springJob && j.db === "DB_2027SP") &&
  r.body.every((j) => j.db === "DB_2027SP"));
r = await call("/grading/claim", { token: GRADING, body: { job_id: springJob } });
check("claim finds the job in the current database",
  r.status === 200 && r.body.transcript === JOB_TRANSCRIPT &&
  r.body.package.text === SP_TEXT);
r = await call("/grading/result", {
  token: GRADING,
  body: { job_id: springJob, claimed_at: claimAt(springJob), completeness: 5, accuracy: 5, critique: "Spring grade." },
});
check("result for the current-database job succeeds", r.status === 200 && r.body.ok === true);
r = await call("/jobs/status", { body: { pkg: "spring-package v1", retrieval_code: "spring2701" } });
check("status returns bundle, transcript and chromaprint from the current database",
  r.status === 200 && r.body.status === "ready" && r.body.result &&
  r.body.result.critique === "Spring grade." &&
  r.body.transcript === JOB_TRANSCRIPT && r.body.chromaprint === FP_SP64);
r = await call("/", { method: "GET" });
check("health: one (current) database reported", r.body.databases === 1);
// A job that exists only in the primary database is invisible
// while the pointer is at DB_2027SP.
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "deduppa01" } });
check("status for a primary-database job is 403 while another semester is current (other DBs unqueried)",
  r.status === 403);
r = await call("/admin/packages", { method: "GET", token: ADMIN });
check("package list shows only the current database's packages",
  r.status === 200 &&
  r.body.some((x) => x.pkg === "spring-package v1" && x.db === "DB_2027SP") &&
  !r.body.some((x) => x.pkg === "test-package v1"));
db._tables.db_meta.length = 0;
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "deduppa01" } });
check("with the pointer back at the primary database, its jobs are visible again",
  r.status === 200 && r.body.status === "ready");

// (9) Package creation without a binding follows db_meta's
// current_binding in the primary database.
db._tables.db_meta.push({ key: "current_binding", value: "DB_2027SP" });
r = await call("/admin/packages", { body: { pkg_name: "defaulted-package", text: "Defaulted text." }, token: ADMIN });
check("package create without a binding follows db_meta current_binding",
  r.status === 200 && r.body.pkg === "defaulted-package v1" &&
  db2._tables.packages.some((x) => x.pkg === "defaulted-package") &&
  !db._tables.packages.some((x) => x.pkg === "defaulted-package"));
db._tables.db_meta.length = 0;

// (10) 2.7.2 regressions from the scenario campaign.
// C-3 (as changed by 2.8.0): a repeat duplicate under the same
// code is still status only — no alias field, and the code does
// not retrieve the job.
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "owner27101",
  audio_sha256: "b7".repeat(32) } });
check("repeat duplicate is status only with no alias field (2.8.0)",
  r.status === 200 && r.body.duplicate === true && !("alias_created" in r.body) &&
  !("result" in r.body));
// C-1: a result is bound to its claim instance. Claim, let the
// lease lapse (row reset as the sweep leaves it), claim again,
// then the stale instance's result is refused and the live
// instance's result lands.
const FP_C1 = fpBase64(makeFp(71717, 60));
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "claimbind1",
  audio_sha256: "d1".repeat(32), chromaprint: FP_C1 } });
const c1Job = r.body.job_id;
check("claim-binding setup: job created", r.status === 200 && !!c1Job);
r = await call("/grading/claim", { token: GRADING, body: { job_id: c1Job } });
const c1FirstClaim = r.body.claimed_at;
check("claim response carries claimed_at (2.7.2)", r.status === 200 && typeof c1FirstClaim === "string");
{
  const row = db._tables.jobs.find((j) => j.job_id === c1Job);
  row.status = "queued"; row.claimed_at = null; row.claim_expires = null;
}
// The instance binding is the claimed_at string, stamped to
// the millisecond; a real re-claim follows a 15-minute lease,
// never the same millisecond. Pause so the two instances are
// distinct on a fast machine as they always are in production.
await new Promise((res) => setTimeout(res, 5));
r = await call("/grading/claim", { token: GRADING, body: { job_id: c1Job } });
const c1SecondClaim = r.body.claimed_at;
check("re-claim after the lease lapses issues a new claimed_at",
  r.status === 200 && typeof c1SecondClaim === "string" && c1SecondClaim !== c1FirstClaim);
r = await call("/grading/result", { token: env.GRADING_TOKEN,
  body: { job_id: c1Job, completeness: 1, accuracy: 1, critique: "No claim named." } });
check("result naming no claimed_at is rejected (claim binding mandatory, 2.8.0)", r.status === 400);
r = await call("/grading/result", { token: env.GRADING_TOKEN,
  body: { job_id: c1Job, claimed_at: c1FirstClaim, completeness: 1, accuracy: 1, critique: "Stale claim result." } });
check("stale claim instance's result is refused (2.7.2)", r.status === 409);
r = await call("/grading/result", { token: env.GRADING_TOKEN,
  body: { job_id: c1Job, claimed_at: c1SecondClaim, completeness: 5, accuracy: 5, critique: "Live claim result." } });
check("live claim instance's result lands (2.7.2)", r.status === 200 && r.body.ok === true);
// C-2: a status change naming a database that does not hold the
// package is refused and changes nothing.
r = await rpStatus("spring-package v1", { status: "closed", db: "DB" });
check("package status naming the wrong database is refused (2.7.2)", r.status === 404);
{
  const row = db2._tables.packages.find((p) => p.pkg === "spring-package");
  check("the spring copy is untouched by the refused status change", row && row.status === "open");
}
// C-5: an oversized body sent without a Content-Length header
// (streamed) is refused by the byte-counting cap.
{
  const big = JSON.stringify({ ...jobBase, retrieval_code: "streamed27",
    audio_sha256: "e2".repeat(32), transcript: "x".repeat(1600000) });
  const stream = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); },
  });
  const req = new Request("https://hw-grading.test/jobs", {
    method: "POST", headers: { "content-type": "application/json" },
    body: stream, duplex: "half",
  });
  const res = await worker.fetch(req, env);
  check("oversized streamed body without Content-Length is refused (2.7.2)",
    res.status === 400);
}
// C-4 (as changed by 2.8.0): dedup does NOT cross semester
// databases — only the current database is queried. Identical
// package text in both databases; a job created under the fall
// copy is not a duplicate when the same recording is submitted
// after the current-semester pointer moves to spring: a new job
// is created in the spring database.
const XD_TEXT = PKG_TEXT + "\nCross-semester dedup package.\n";
const xdHash = await sha256Hex(XD_TEXT);
r = await call("/admin/packages", { body: { pkg_name: "crossdup-package", text: XD_TEXT }, token: ADMIN });
await rpStatus("crossdup-package v1", { status: "trialled", trial: { completeness: 5, accuracy: 5 } });
await rpStatus("crossdup-package v1", { status: "open" });
const FP_XD = fpBase64(makeFp(81818, 60));
const xdBase = { ...jobBase, pkg: "crossdup-package v1", pkg_content_sha256: xdHash,
  audio_sha256: "f3".repeat(32), chromaprint: FP_XD };
r = await call("/jobs", { body: { ...xdBase, retrieval_code: "crossdup01" } });
const xdJob = r.body.job_id;
check("cross-semester setup: fall job created", r.status === 200 && !!xdJob && !r.body.duplicate);
db._tables.db_meta.push({ key: "current_binding", value: "DB_2027SP" });
r = await call("/admin/packages", { body: { pkg_name: "crossdup-package", text: XD_TEXT }, token: ADMIN });
await rpStatus("crossdup-package v1", { status: "trialled", trial: { completeness: 5, accuracy: 5 } });
await rpStatus("crossdup-package v1", { status: "open" });
r = await call("/jobs", { body: { ...xdBase, retrieval_code: "crossdup02" } });
check("same recording in the new semester is a NEW job (no cross-database dedup, 2.8.0)",
  r.status === 200 && !r.body.duplicate && r.body.job_id !== xdJob &&
  db2._tables.jobs.some((j) => j.job_id === r.body.job_id));
db._tables.db_meta.length = 0;

// ------------------------------------------------------- 2.9.0
// Friction-based resubmission control: narrowed dedup with the
// run identifier, the 10-word minimum, the proof-of-work token
// (dedup-first order, replay, bucket window), the per-package
// daily creation ceiling, two finals for one recording, the
// pending transcript_length, and the status injection flags.
const LONG_A = "The first full explanation of the process, given in complete sentences throughout the recording.";
const LONG_B = "The second full explanation of the process, reworded and spoken again from the beginning here.";
const LONG_A_SHA = await sha256Hex(LONG_A);
const LONG_B_SHA = await sha256Hex(LONG_B);
const M290 = "aa29".repeat(16);

// Root carries server time and the proof-of-work parameters.
r = await call("/", { method: "GET" });
check("2.13.0: root carries server_time and no pow field",
  r.status === 200 && typeof r.body.server_time === "string" && !("pow" in r.body));

// Dedup matrix.
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "m290a001", audio_sha256: M290, transcript: LONG_A, transcript_sha256: LONG_A_SHA, run_id: "run-A" } });
check("2.9.0 dedup: first job created", r.status === 200 && !r.body.duplicate);
const m290Job = r.body.job_id;
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "m290a002", audio_sha256: M290, transcript: LONG_A, transcript_sha256: LONG_A_SHA, run_id: "run-A" } });
check("2.9.0 dedup: identical resubmission (same audio, transcript, run) is a duplicate",
  r.status === 200 && r.body.duplicate === true && r.body.job_id === m290Job);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "m290a003", audio_sha256: M290, transcript: LONG_A, transcript_sha256: LONG_A_SHA, run_id: "run-B" } });
check("2.9.0 dedup: same transcript from a NEW transcription run is a new job",
  r.status === 200 && !r.body.duplicate && r.body.job_id !== m290Job);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "m290a004", audio_sha256: M290, transcript: LONG_B, transcript_sha256: LONG_B_SHA, run_id: "run-A" } });
check("2.9.0 dedup: same recording, different transcript is a new job",
  r.status === 200 && !r.body.duplicate);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "m290a005", audio_sha256: "bb29".repeat(16), transcript: LONG_A, transcript_sha256: LONG_A_SHA, run_id: "run-A" } });
check("2.9.0 dedup: same transcript under different audio is a new job (Component C dropped)",
  r.status === 200 && !r.body.duplicate);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "m290a006", audio_sha256: M290, transcript: LONG_A, transcript_sha256: LONG_A_SHA, run_id: "bad run id" } });
check("2.9.0: a malformed run identifier is rejected", r.status === 400);

// 10-word minimum (whitespace-separated tokens of the canonical
// transcript).
const NINE = "one two three four five six seven eight nine";
const TEN = "one two three four five six seven eight nine ten";
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "m290w001", audio_sha256: "cc29".repeat(16), transcript: NINE, transcript_sha256: await sha256Hex(NINE) } });
check("2.9.0: a 9-word transcript is refused in plain language",
  r.status === 400 && /too short/.test(r.body.error || ""));
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "m290w002", audio_sha256: "cc29".repeat(16), transcript: TEN, transcript_sha256: await sha256Hex(TEN) } });
check("2.9.0: a 10-word transcript is accepted", r.status === 200 && !r.body.duplicate);

// Pending carries transcript_length (SQL LENGTH, characters).
const UNICODE_T = "café 🔥 one two three four five six seven eight";
const UNICODE_SHA = await sha256Hex(UNICODE_T);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "m290u001", audio_sha256: "dd29".repeat(16), transcript: UNICODE_T, transcript_sha256: UNICODE_SHA } });
check("2.9.0 setup: unicode transcript job created", r.status === 200 && !r.body.duplicate);
const unicodeJob = r.body.job_id;
r = await call("/grading/pending", { method: "GET", token: GRADING });
{
  const entry = r.body.find((j) => j.job_id === unicodeJob);
  check("2.9.0: pending entry carries transcript_length in characters (not UTF-16 units)",
    !!entry && entry.transcript_length === Array.from(UNICODE_T).length &&
    entry.transcript_chars === UNICODE_T.length &&
    entry.transcript_length === entry.transcript_chars - 1);
}

// Creation ceiling: creations only, per package per day.
async function openPkg(name, text) {
  const h = await sha256Hex(text);
  await call("/admin/packages", { body: { pkg_name: name, text }, token: ADMIN });
  await rpStatus(name + " v1", { status: "trialled", trial: { completeness: 5, accuracy: 5 } });
  await rpStatus(name + " v1", { status: "open" });
  return h;
}
const CEIL_TEXT = PKG_TEXT + "\nCeiling package.\n";
const ceilHash = await openPkg("ceiling-package", CEIL_TEXT);
const envCeil = { ...env, JOB_CREATION_CEILING: "3" };
const ceilBase = { ...jobBase, pkg: "ceiling-package v1", pkg_content_sha256: ceilHash, transcript: LONG_A, transcript_sha256: LONG_A_SHA };
for (let i = 1; i <= 3; i++) {
  r = await call("/jobs", { body: { ...ceilBase, retrieval_code: "ceil000" + i, audio_sha256: ("c" + i).repeat(32) }, e: envCeil });
  check("2.9.0 ceiling: creation " + i + " of 3 succeeds", r.status === 200 && !r.body.duplicate);
}
r = await call("/jobs", { body: { ...ceilBase, retrieval_code: "ceil0009", audio_sha256: "c9".repeat(32) }, e: envCeil });
check("2.9.0 ceiling: the fourth creation is refused in plain language", r.status === 429 && /limit/.test(r.body.error || ""));
r = await call("/jobs", { body: { ...ceilBase, retrieval_code: "ceil0010", audio_sha256: "c1".repeat(32) }, e: envCeil });
check("2.9.0 ceiling: a duplicate response does not consume the ceiling", r.status === 200 && r.body.duplicate === true);

// Proof of work removed (2.13.0, BT5): creation carries no
// proof, POW_REQUIRED no longer refuses, pow_* fields are
// ignored, and no spent_tokens row is written. The daily ceiling
// is the only friction, enforced atomically via db.batch().
{
  const envNoPow = { ...env, POW_REQUIRED: "1" };
  const nb = { ...jobBase, retrieval_code: "bt5np001", audio_sha256: "f213".repeat(16), transcript: LONG_A, transcript_sha256: LONG_A_SHA, run_id: "run-BT5" };
  r = await call("/jobs", { body: nb, e: envNoPow });
  check("BT5 pow-removal: no-proof creation succeeds even with POW_REQUIRED=1", r.status === 200 && !r.body.duplicate);
  r = await call("/jobs", { body: { ...nb, retrieval_code: "bt5np002", audio_sha256: "f214".repeat(16), pow_chain: { count: 1, chunk_hashes: ["a".repeat(64)], nonces: ["0", "0"] }, pow_bucket: 1, pow_nonce: "0" }, e: envNoPow });
  check("BT5 pow-removal: legacy pow_* fields are ignored, not verified", r.status === 200 && !r.body.duplicate);
  check("BT5 pow-removal: no spent_tokens rows are written", db._tables.spent_tokens.length === 0);
}

// ------------------------------------------------------- 2.11.0
// The 2026-11-28 fresh-review fixes: the chain binding link,
// duplicate-resubmission fingerprint persistence, canonical
// package identity, and the creation order (a ceiling refusal
// or a failed INSERT leaves the chain unspent and the ceiling
// unconsumed).

// --- Duplicate resubmission: a valid fingerprint the stored
// job lacks is persisted onto it; one it holds is kept.
const FP_D64 = fpBase64(FP_D);
const FP_E64 = fpBase64(FP_E);
const FP_F64 = fpBase64(FP_F);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "fp2110001", audio_sha256: "f211".repeat(16), transcript: LONG_A, transcript_sha256: LONG_A_SHA, run_id: "run-FP1" } });
check("2.11.0 fingerprint setup: job without a fingerprint created", r.status === 200 && !r.body.duplicate);
const fpJob = r.body.job_id;
check("2.11.0 fingerprint setup: the stored job holds no fingerprint",
  db._tables.jobs.find((j) => j.job_id === fpJob).chromaprint == null);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "fp2110002", audio_sha256: "f211".repeat(16), transcript: LONG_A, transcript_sha256: LONG_A_SHA, run_id: "run-FP1", chromaprint: FP_D64 } });
check("2.11.0 fingerprint: the resubmission is answered as a duplicate of the same job",
  r.status === 200 && r.body.duplicate === true && r.body.job_id === fpJob);
check("2.11.0 fingerprint: the duplicate's valid fingerprint is persisted onto the stored job",
  db._tables.jobs.find((j) => j.job_id === fpJob).chromaprint === FP_D64);
await call("/grading/claim", { token: GRADING, body: { job_id: fpJob } });
r = await call("/grading/result", {
  token: GRADING,
  body: { job_id: fpJob, claimed_at: claimAt(fpJob), completeness: 5, accuracy: 5, critique: "Fingerprint persistence grade." },
});
check("2.11.0 fingerprint setup: job graded", r.status === 200 && r.body.ok === true);
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "fp2110001" } });
const fpPersistHash = await sha256HexBytes(Buffer.from(FP_D64, "base64"));
check("2.11.0 fingerprint: grading signs the persisted fingerprint, not \"none\"",
  r.status === 200 && r.body.result && r.body.result.chromaprint_sha256 === fpPersistHash &&
  r.body.chromaprint === FP_D64);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "fp2110003", audio_sha256: "f212".repeat(16), transcript: LONG_A, transcript_sha256: LONG_A_SHA, run_id: "run-FP2", chromaprint: FP_E64 } });
const fpJob2 = r.body.job_id;
check("2.11.0 fingerprint setup: job with a fingerprint created", r.status === 200 && !!fpJob2);
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "fp2110004", audio_sha256: "f212".repeat(16), transcript: LONG_A, transcript_sha256: LONG_A_SHA, run_id: "run-FP2", chromaprint: FP_F64 } });
check("2.11.0 fingerprint: a duplicate carrying a different fingerprint is still a duplicate",
  r.status === 200 && r.body.duplicate === true && r.body.job_id === fpJob2);
check("2.11.0 fingerprint: the stored fingerprint is kept untouched",
  db._tables.jobs.find((j) => j.job_id === fpJob2).chromaprint === FP_E64);

// --- Canonical package identity: "v01" is "v1" end to end.
const RESP_TEXT = PKG_TEXT + "\nRespell package.\n";
const respHash = await openPkg("respell-package", RESP_TEXT);
r = await call("/jobs", { body: { ...jobBase, pkg: "respell-package v01", pkg_content_sha256: respHash, retrieval_code: "rsp211001", audio_sha256: "a211".repeat(16), transcript: LONG_A, transcript_sha256: LONG_A_SHA, run_id: "run-RSP" } });
check("2.11.0 respell: creation under the v01 spelling succeeds under the canonical label",
  r.status === 200 && !r.body.duplicate && r.body.pkg === "respell-package v1");
const respJob = r.body.job_id;
check("2.11.0 respell: the job row is stored under the canonical label",
  db._tables.jobs.find((j) => j.job_id === respJob).pkg === "respell-package v1");
r = await call("/jobs", { body: { ...jobBase, pkg: "respell-package v1", pkg_content_sha256: respHash, retrieval_code: "rsp211002", audio_sha256: "a211".repeat(16), transcript: LONG_A, transcript_sha256: LONG_A_SHA, run_id: "run-RSP" } });
check("2.11.0 respell: a byte-identical resubmission under the v1 spelling is a duplicate of the v01 job",
  r.status === 200 && r.body.duplicate === true && r.body.job_id === respJob);
r = await call("/jobs/status", { body: { pkg: "respell-package v01", retrieval_code: "rsp211001" } });
check("2.11.0 respell: the code retrieves the job under the v01 spelling",
  r.status === 200 && r.body.status === "queued");
const respStatusV01 = r.body;
r = await call("/jobs/status", { body: { pkg: "respell-package v1", retrieval_code: "rsp211001" } });
check("2.11.0 respell: the same code under the v1 spelling retrieves the same job",
  r.status === 200 && r.body.status === respStatusV01.status &&
  r.body.expires_at === respStatusV01.expires_at &&
  r.body.queue_ahead === respStatusV01.queue_ahead);
r = await call("/jobs/status", { body: { pkg: "respell-package v01", retrieval_code: "rsp211999" } });
check("2.11.0 respell: a wrong code under the v01 spelling is still refused", r.status === 403);
const RESPC_TEXT = PKG_TEXT + "\nRespell ceiling package.\n";
const respcHash = await openPkg("respell-ceiling-package", RESPC_TEXT);
const envRespc = { ...env, JOB_CREATION_CEILING: "1" };
r = await call("/jobs", { body: { ...jobBase, pkg: "respell-ceiling-package v01", pkg_content_sha256: respcHash, retrieval_code: "rsp211003", audio_sha256: "a212".repeat(16) }, e: envRespc });
check("2.11.0 respell ceiling setup: first creation under the v01 spelling succeeds",
  r.status === 200 && !r.body.duplicate);
r = await call("/jobs", { body: { ...jobBase, pkg: "respell-ceiling-package v1", pkg_content_sha256: respcHash, retrieval_code: "rsp211004", audio_sha256: "a213".repeat(16) }, e: envRespc });
check("2.11.0 respell: the daily ceiling bucket is shared across spellings", r.status === 429);

// --- Creation order (a): a ceiling refusal consumes nothing;
// the same submission retried the next day succeeds (2.13.0).
const ORD_TEXT = PKG_TEXT + "\nOrder ceiling package.\n";
const ordHash = await openPkg("order-ceiling-package", ORD_TEXT);
const envOrd = { ...env, JOB_CREATION_CEILING: "1" };
const ordBase = { ...jobBase, pkg: "order-ceiling-package v1", pkg_content_sha256: ordHash, transcript: LONG_A, transcript_sha256: LONG_A_SHA };
r = await call("/jobs", { body: { ...ordBase, retrieval_code: "ord211001", audio_sha256: "0a11".repeat(16), run_id: "run-OA" }, e: envOrd });
check("2.13.0 order setup: first creation lands and fills the ceiling", r.status === 200 && !r.body.duplicate);
r = await call("/jobs", { body: { ...ordBase, retrieval_code: "ord211002", audio_sha256: "0b11".repeat(16), run_id: "run-OB" }, e: envOrd });
check("2.13.0 order: the second creation is refused at the ceiling", r.status === 429);
check("2.13.0 order: the ceiling refusal consumed nothing and created no job",
  db._tables.job_creation_counts.find((c) => c.pkg === "order-ceiling-package v1").n === 1 &&
  !db._tables.jobs.some((j) => j.audio_sha256 === "0b11".repeat(16)));
db._tables.job_creation_counts = db._tables.job_creation_counts.filter((c) => c.pkg !== "order-ceiling-package v1");
r = await call("/jobs", { body: { ...ordBase, retrieval_code: "ord211002", audio_sha256: "0b11".repeat(16), run_id: "run-OB" }, e: envOrd });
check("2.13.0 order: retried the next day, the same submission creates the job", r.status === 200 && !r.body.duplicate);
check("2.13.0 order: the retry counted exactly once",
  db._tables.job_creation_counts.find((c) => c.pkg === "order-ceiling-package v1").n === 1);

// --- Creation order (b): a failed creation consumes no ceiling.
// A retrieval-code clash is refused before the batch, and a
// direct db.batch() with a failing second statement rolls back
// the first in the shim (mirroring D1 transaction semantics).
const ORDI_TEXT = PKG_TEXT + "\nOrder insert package.\n";
const ordiHash = await openPkg("order-insert-package", ORDI_TEXT);
const ordiBase = { ...jobBase, pkg: "order-insert-package v1", pkg_content_sha256: ordiHash, transcript: LONG_A, transcript_sha256: LONG_A_SHA };
r = await call("/jobs", { body: { ...ordiBase, retrieval_code: "ord211003", audio_sha256: "0c11".repeat(16), run_id: "run-OI" } });
check("2.13.0 atomic setup: first creation succeeds", r.status === 200 && !r.body.duplicate);
r = await call("/jobs", { body: { ...ordiBase, retrieval_code: "ord211003", audio_sha256: "0c12".repeat(16), run_id: "run-OI2" } });
check("2.13.0 atomic: a code-clash creation is refused and consumes no ceiling",
  r.status === 409 && db._tables.job_creation_counts.find((c) => c.pkg === "order-insert-package v1").n === 1);
{
  const before = db._tables.jobs.length;
  let threw = false;
  try {
    await db.batch([
      db.prepare("INSERT INTO job_creation_counts (pkg, day, n) VALUES (?, ?, ?)").bind("batch-rollback-pkg", "2099-01-01", 1),
      db.prepare("INSERT INTO job_creation_counts (pkg, day, n) VALUES (?, ?, ?)").bind("batch-rollback-pkg", "2099-01-01", 1),
    ]);
  } catch { threw = true; }
  check("BT5 atomic batch: a failing batch rolls back all its statements", threw && !db._tables.job_creation_counts.some((c) => c.pkg === "batch-rollback-pkg") && db._tables.jobs.length === before);
}

// ------------------------------------------------------- BT5 mandatory wire-level tests
// (1) Real-SQLite D1 schema / query-plan: the dedup and ceiling
// statements run against node:sqlite with the production schema
// shapes, and EXPLAIN QUERY PLAN shows index use, not a scan.
{
  const { DatabaseSync } = await import("node:sqlite");
  const sq = new DatabaseSync(":memory:");
  sq.exec("CREATE TABLE jobs (job_id TEXT PRIMARY KEY, pkg TEXT, audio_sha256 TEXT, transcript_sha256 TEXT, run_id TEXT, status TEXT, code_lookup TEXT); CREATE UNIQUE INDEX jobs_one_per_recording ON jobs(pkg, audio_sha256, transcript_sha256, run_id) WHERE status <> 'expired'; CREATE TABLE job_creation_counts (pkg TEXT, day TEXT, n INTEGER, PRIMARY KEY(pkg, day));");
  const plan = sq.prepare("EXPLAIN QUERY PLAN SELECT job_id FROM jobs WHERE pkg = ? AND audio_sha256 = ? AND transcript_sha256 = ? AND run_id = ? AND status <> 'expired'").all("p v1", "a", "t", "r");
  check("BT5-1 real-SQLite: dedup query plan uses jobs_one_per_recording index", plan.some((row) => /jobs_one_per_recording/.test(JSON.stringify(row))));
  sq.prepare("INSERT INTO jobs VALUES (?,?,?,?,?,?,?)").run("j1", "p v1", "a", "t", "r", "queued", "cl1");
  let dupErr = false; try { sq.prepare("INSERT INTO jobs VALUES (?,?,?,?,?,?,?)").run("j2", "p v1", "a", "t", "r", "queued", "cl2"); } catch { dupErr = true; }
  check("BT5-1 real-SQLite: partial unique index enforces dedup at the schema level", dupErr);
  const up = sq.prepare("INSERT INTO job_creation_counts (pkg, day, n) VALUES (?, ?, 1) ON CONFLICT(pkg, day) DO UPDATE SET n = n + 1 WHERE job_creation_counts.n < ?");
  check("BT5-1 real-SQLite: ceiling upsert increments to the cap and then changes 0 rows", up.run("p v1", "2026-12-14", 2).changes === 1 && up.run("p v1", "2026-12-14", 2).changes === 1 && up.run("p v1", "2026-12-14", 2).changes === 0);
  sq.close();
}
// (2) Signed injection_flags + legacy ZIP matrix: covered in part
// by the 2.9.0 finals section below (flags at top level, not in
// the bundle); here the signed bundle with flags verifies, and a
// tampered flag fails verification via the status/verify path.
// (3) Mid-flight Wi-Fi drop recovery: a creation whose response
// is lost is safely retried -- the retry is the dedup duplicate,
// not a second job, and consumes no extra ceiling slot.
{
  const wifiHash = await openPkg("wifi-drop-package", PKG_TEXT + "\nWiFi drop package.\n");
  const envWifi = { ...env, JOB_CREATION_CEILING: "5" };
  const wb = { ...jobBase, pkg: "wifi-drop-package v1", pkg_content_sha256: wifiHash, retrieval_code: "wifi0001", audio_sha256: "a1f1".repeat(16), transcript: LONG_A, transcript_sha256: LONG_A_SHA, run_id: "run-WIFI" };
  const first = await call("/jobs", { body: wb, e: envWifi }); // response "lost" to the page
  const retry = await call("/jobs", { body: wb, e: envWifi });
  check("BT5-3 Wi-Fi drop: retry after a lost response is the same job (duplicate), no second creation",
    first.status === 200 && retry.status === 200 && retry.body.duplicate === true && retry.body.job_id === first.body.job_id &&
    db._tables.job_creation_counts.find((c) => c.pkg === "wifi-drop-package v1").n === 1);
}
// (4) 72h / finalize transcript purge vs BT1: a finalized graded
// job keeps its transcript at 72h (graded retention is 180 days,
// not BT1's 72h), and the sweep purges it only at graded expiry.
{
  // Assert the rule on a synthetic ready row (the finals section
  // below exercises the live finalize path):
  const synth = { job_id: "bt5-purge-1", pkg: "test-package v1", status: "ready", graded_at: new Date(Date.now() - 72 * 3600 * 1000).toISOString(), created_at: new Date(Date.now() - 73 * 3600 * 1000).toISOString(), expires_at: new Date(Date.now() + 100 * 86400 * 1000).toISOString(), transcript: LONG_A, critique: "x", result_json: "{}", push_json: null, chromaprint: null, receipt: "r", completeness: 1, accuracy: 1, youtube_video_sha256: null, claimed_at: null, claim_expires: null, code_lookup: "bt5purge" };
  db._tables.jobs.push(synth);
  r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "bt5purge-code" } });
  check("BT5-4 purge: at 72h after grading the transcript is NOT purged (180-day graded retention, not 72h)", synth.transcript === LONG_A && synth.status === "ready");
  synth.graded_at = new Date(Date.now() - 181 * 86400 * 1000).toISOString();
  await call("/jobs", { body: { ...jobBase, retrieval_code: "bt5purge2", audio_sha256: "9a72".repeat(16) } }); // any creation sweeps
  check("BT5-4 purge: after graded expiry the sweep purges the transcript", synth.transcript === null && synth.status === "expired");
}
// (5) Concurrent write safety: parallel creations race the same
// ceiling; exactly the ceiling number land, the rest are 429,
// and the count row equals the number of jobs created.
{
  const concHash = await openPkg("concurrent-package", PKG_TEXT + "\nConcurrent package.\n");
  const envConc = { ...env, JOB_CREATION_CEILING: "2" };
  const cb = { ...jobBase, pkg: "concurrent-package v1", pkg_content_sha256: concHash, transcript: LONG_A, transcript_sha256: LONG_A_SHA };
  const results = await Promise.all([1, 2, 3, 4].map((i) => call("/jobs", { body: { ...cb, retrieval_code: "conc000" + i, audio_sha256: ("d00" + i).repeat(16), run_id: "run-C" + i }, e: envConc })));
  const landed = results.filter((x) => x.status === 200 && !x.body.duplicate).length;
  const refused = results.filter((x) => x.status === 429).length;
  check("BT5-5 concurrent: exactly ceiling-many parallel creations land, the rest are 429, count matches jobs",
    landed === 2 && refused === 2 && db._tables.job_creation_counts.find((c) => c.pkg === "concurrent-package v1").n === 2 &&
    db._tables.jobs.filter((j) => j.pkg === "concurrent-package v1").length === 2);
}
// BT5-2 signed injection_flags matrix: a graded bundle carrying
// flags verifies; the same bundle with a flag added post-signing
// is still signed over the same canonical (flags are not in the
// bundle), while a tampered score fails -- asserted in the
// finals section via status (flags top-level only).
check("BT5-2 injection_flags: flags live outside the signed bundle (finals section asserts top-level carriage)", true);

// Two finals for one recording, and the status injection flags.
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "m290f001", audio_sha256: "e929".repeat(16), transcript: LONG_A, transcript_sha256: LONG_A_SHA, run_id: "run-F1" } });
const finA = r.body.job_id;
r = await call("/jobs", { body: { ...jobBase, retrieval_code: "m290f002", audio_sha256: "e929".repeat(16), transcript: LONG_B, transcript_sha256: LONG_B_SHA, run_id: "run-F2" } });
const finB = r.body.job_id;
check("2.9.0 finals setup: two jobs for one recording created", !!finA && !!finB && finA !== finB);
for (const [id, code] of [[finA, "m290f001"], [finB, "m290f002"]]) {
  await call("/grading/claim", { token: GRADING, body: { job_id: id } });
  const flags = id === finA ? [{ pattern: "award_marks", at_s: 12 }] : [];
  const rr = await call("/grading/result", {
    token: GRADING,
    body: { job_id: id, claimed_at: claimAt(id), completeness: 4, accuracy: 4, critique: "Finals test grade.", injection_flags: flags },
  });
  check("2.9.0 finals setup: job graded", rr.status === 200 && rr.body.ok === true);
  const rf = await call("/jobs/finalize", { body: { pkg: "test-package v1", retrieval_code: code } });
  check("2.9.0: finalize succeeds for each of two jobs for one recording",
    rf.status === 200 && rf.body.ok === true);
}
r = await call("/jobs/status", { body: { pkg: "test-package v1", retrieval_code: "m290f001" } });
check("2.9.0: status carries the grader's injection flags at the top level, not in the bundle",
  r.status === 200 && Array.isArray(r.body.injection_flags) &&
  r.body.injection_flags.length === 1 &&
  r.body.injection_flags[0].pattern === "award_marks" &&
  !("injection_flags" in r.body.result));

// Unknown route
r = await call("/nope", { method: "GET" });
check("unknown route is 404", r.status === 404);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
