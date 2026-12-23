// P17 Auth Hardening tests for worker/worker.js (no network access).
// Run locally in Node:
//   node worker/test_p17_auth.mjs
import assert from "node:assert/strict";
import crypto from "node:crypto";
import worker from "./worker.js";

function sha256(s) {
  return crypto.createHash("sha256").update(s).digest("hex");
}

function createDb(opts = {}) {
  const { dropOwnerIdOnPackages = false } = opts;
  const tables = {
    packages: [],
    jobs: [],
    db_meta: [],
    spent_tokens: [],
    job_creation_counts: [],
    grading_telemetry: [],
    teachers: [],
    teacher_tokens: [],
  };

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
        const rv = row[m[1]];
        return typeof rv === "string" && rv.toLowerCase() === String(val).toLowerCase();
      }
      m = /^(\w+)\s+IS\s+NOT\s+NULL$/i.exec(c);
      if (m) return row[m[1]] !== null && row[m[1]] !== undefined;
      m = /^(\w+)\s+IS\s+NULL$/i.exec(c);
      if (m) return row[m[1]] === null || row[m[1]] === undefined;
      m = /^(\w+)\s+IN\s+\(([^)]+)\)$/i.exec(c);
      if (m && !/SELECT/i.test(m[2])) {
        const vals = m[2].split(",").map((v) => resolveToken(v, args, ptr));
        return vals.includes(row[m[1]]);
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
    if (dropOwnerIdOnPackages && /\bFROM\s+packages\b/i.test(sql) && /\bowner_id\b/i.test(sql)) {
      throw new Error("D1_ERROR: no column named owner_id");
    }
    const gm = /^SELECT\s+(.+?)\s+FROM\s+(\w+)(?:\s+WHERE\s+(.+?))?\s+GROUP\s+BY\s+(.+?)(?:\s+ORDER\s+BY\s+(.+))?$/is.exec(sql.trim());
    if (gm) {
      return [];
    }
    const m = /^SELECT\s+(.+?)\s+FROM\s+(\w+)(?:\s+WHERE\s+(.+?))?(?:\s+ORDER\s+BY\s+(.+))?$/is.exec(sql.trim());
    if (!m) throw new Error("unsupported SELECT: " + sql);
    const [, list, table, where] = m;
    const rows = tables[table].filter((r) => evalConds(r, where, args, { i: 0 }));
    const agg = /^COUNT\(\*\)\s+AS\s+(\w+)$/i.exec(list.trim());
    if (agg) return [{ [agg[1]]: rows.length }];
    const mx = /^MAX\((\w+)\)\s+AS\s+(\w+)$/i.exec(list.trim());
    if (mx) return [{ [mx[2]]: rows.length ? Math.max(...rows.map((r) => r[mx[1]])) : null }];
    if (list.trim() === "*") return rows.map((r) => ({ ...r }));
    const cols = list.split(",").map((s) => s.trim());
    return rows.map((r) => {
      const o = {};
      for (const c of cols) o[c] = r[c];
      return o;
    });
  }

  function execWrite(sql, args) {
    sql = sql.trim();
    if (dropOwnerIdOnPackages && /\bINTO\s+packages\b/i.test(sql) && /\bowner_id\b/i.test(sql)) {
      throw new Error("D1_ERROR: table packages has no column named owner_id");
    }
    let m = /^INSERT(?:\s+OR\s+(REPLACE))?\s+INTO\s+(\w+)\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)$/is.exec(sql);
    if (m) {
      const [, orMode, table, colStr, valStr] = m;
      const cols = colStr.split(",").map((s) => s.trim());
      const toks = valStr.split(",").map((s) => s.trim());
      const ptr = { i: 0 };
      const row = {};
      cols.forEach((c, i) => { row[c] = resolveToken(toks[i], args, ptr); });
      if (orMode && orMode.toUpperCase() === "REPLACE") {
        const pk = table === "grading_telemetry" ? "job_id" : table === "db_meta" ? "key" : null;
        if (pk) tables[table] = tables[table].filter((r) => r[pk] !== row[pk]);
      }
      if (table === "teachers" && row.email) {
        if (tables.teachers.some((r) => r.email && r.email.toLowerCase() === row.email.toLowerCase())) {
          throw new Error("UNIQUE constraint failed: teachers_email_lower");
        }
      }
      if (table === "packages" && tables.packages.some((r) => r.pkg === row.pkg && r.version === row.version)) {
        throw new Error("UNIQUE constraint failed: packages.pkg, packages.version");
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
      let changes = 0;
      for (const row of tables[table]) {
        const ptr = { i: 0 };
        const assigns = rawAssigns.map(([c, tok]) => [c, resolveToken(tok, args, ptr)]);
        if (evalConds(row, where, args, ptr)) {
          for (const [c, v] of assigns) row[c] = v;
          changes++;
        }
      }
      return changes;
    }
    throw new Error("unsupported statement: " + sql);
  }

  function prepare(sql) {
    let bound = [];
    const stmt = {
      bind(...a) { bound = a; return stmt; },
      async first() { const r = execSelect(sql, bound); return r.length ? r[0] : null; },
      async all() { return { results: execSelect(sql, bound) }; },
      async run() { return { success: true, meta: { changes: execWrite(sql, bound) } }; },
    };
    return stmt;
  }

  return { prepare, _tables: tables };
}

function makeEnv(db, overrides = {}) {
  return {
    DB: db,
    SIGNING_SECRET: "test-signing-secret-1234567890abcdef",
    ADMIN_TOKEN: "master-admin-token",
    GRADING_TOKEN: "test-grading-token",
    GRADER_MODE: "openrouter",
    OPENROUTER_API_KEY: "sk-or-master-key",
    OPENROUTER_MODEL: "anthropic/claude-sonnet-5.5",
    TEACHER_INVITE_CODE: "uc-invite-secret-v1",
    KEY_ENCRYPTION_SECRET: "aes-gcm-master-secret-for-tests-1234567890",
    __fetch: async (url) => {
      if (String(url).includes("/api/v1/key")) {
        return new Response(JSON.stringify({ data: { label: "ok" } }), { status: 200 });
      }
      return new Response("not mocked", { status: 500 });
    },
    ...overrides,
  };
}

async function req(env, method, path, body, headers = {}) {
  const pending = [];
  const ctx = { waitUntil(p) { pending.push(p); } };
  const r = new Request("https://hw-grading-staging.workers.dev" + path, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await worker.fetch(r, env, ctx);
  const data = res.status === 204 ? null : await res.json();
  return { status: res.status, data, pending };
}

const SAMPLE_PKG = `# Prompt package (pkg: che-hw1)

## Homework description
Steady-state evaporator mass balance.

## Lecture transcript portions
F = V + L and F*xF = L*xL.

## Grading basis
Score 0-5 completeness and accuracy.`;

let passed = 0;
async function check(name, fn) {
  await fn();
  console.log("PASS " + name);
  passed++;
}

await check("fail-closed HTTP 402 for teachers when packages lacks owner_id", async () => {
  const primaryDb = createDb();
  const semDb = createDb({ dropOwnerIdOnPackages: true });
  primaryDb._tables.db_meta.push({ key: "current_binding", value: "DB_2027SP" });
  const env = makeEnv(primaryDb, { DB_2027SP: semDb });

  const reg = await req(env, "POST", "/teachers/register", {
    invite_code: "uc-invite-secret-v1",
    openrouter_api_key: "sk-or-teacher-a",
    label: "Prof A",
    email: "profa@uc.edu",
    password: "StrongPassword123!",
  });
  assert.equal(reg.status, 200);

  const create = await req(
    env,
    "POST",
    "/admin/packages",
    { pkg_name: "che-hw1", text: SAMPLE_PKG },
    { "x-admin-token": reg.data.admin_token },
  );
  assert.equal(create.status, 402);
  assert.equal(semDb._tables.packages.length, 0, "must not insert unowned package");
});

await check("cross-teacher duplicate pkg slug rejected with plain-English HTTP 409", async () => {
  const db = createDb();
  const env = makeEnv(db);

  const regA = await req(env, "POST", "/teachers/register", {
    invite_code: "uc-invite-secret-v1",
    openrouter_api_key: "sk-or-teacher-a",
    label: "Prof A",
    email: "profa@uc.edu",
    password: "StrongPassword123!",
  });
  const regB = await req(env, "POST", "/teachers/register", {
    invite_code: "uc-invite-secret-v1",
    openrouter_api_key: "sk-or-teacher-b",
    label: "Prof B",
    email: "profb@uc.edu",
    password: "StrongPassword456!",
  });
  assert.equal(regA.status, 200);
  assert.equal(regB.status, 200);

  const cA1 = await req(
    env,
    "POST",
    "/admin/packages",
    { pkg_name: "shared-slug", text: SAMPLE_PKG },
    { "x-admin-token": regA.data.admin_token },
  );
  assert.equal(cA1.status, 200);

  // Prof B trying the same slug must get HTTP 409
  const cB = await req(
    env,
    "POST",
    "/admin/packages",
    { pkg_name: "shared-slug", text: SAMPLE_PKG + "\nExtra line." },
    { "x-admin-token": regB.data.admin_token },
  );
  assert.equal(cB.status, 409);
  assert.match(cB.data.error, /already in use by another instructor/i);

  // Prof A can still publish v2 of their own slug
  const cA2 = await req(
    env,
    "POST",
    "/admin/packages",
    { pkg_name: "shared-slug", text: SAMPLE_PKG + "\nUpdated v2." },
    { "x-admin-token": regA.data.admin_token },
  );
  assert.equal(cA2.status, 200);
  assert.equal(cA2.data.version, 2);
});

await check("unique lower(email), PBKDF2-SHA256 100k login, 5-strike lockout, multi-device tokens, logout", async () => {
  const db = createDb();
  const env = makeEnv(db);

  const reg = await req(env, "POST", "/teachers/register", {
    invite_code: "uc-invite-secret-v1",
    openrouter_api_key: "sk-or-teacher-a",
    label: "Prof A",
    email: "ProfA@UC.EDU",
    password: "CorrectPassword123!",
    device_label: "Office PC",
  });
  assert.equal(reg.status, 200);
  assert.equal(reg.data.email, "profa@uc.edu");

  // Case-insensitive duplicate email must be rejected with 409
  const dup = await req(env, "POST", "/teachers/register", {
    invite_code: "uc-invite-secret-v1",
    openrouter_api_key: "sk-or-teacher-a2",
    label: "Prof A2",
    email: "profa@uc.edu",
    password: "AnotherPassword123!",
  });
  assert.equal(dup.status, 409);

  // Multi-device login mints a second independent token
  const loginB = await req(env, "POST", "/teachers/login", {
    email: "PROFA@uc.edu",
    password: "CorrectPassword123!",
    device_label: "Home Laptop",
  });
  assert.equal(loginB.status, 200);
  assert.notEqual(loginB.data.admin_token, reg.data.admin_token);
  assert.equal(db._tables.teacher_tokens.length, 2);

  // Logout Device A only revokes Device A; Device B still works
  const outA = await req(env, "POST", "/teachers/logout", {}, { "x-admin-token": reg.data.admin_token });
  assert.equal(outA.status, 200);
  const checkA = await req(env, "GET", "/admin/packages", undefined, { "x-admin-token": reg.data.admin_token });
  assert.equal(checkA.status, 401);
  const checkB = await req(env, "GET", "/admin/packages", undefined, { "x-admin-token": loginB.data.admin_token });
  assert.equal(checkB.status, 200);

  // 5-strike lockout
  for (let i = 1; i <= 4; i++) {
    const bad = await req(env, "POST", "/teachers/login", { email: "profa@uc.edu", password: "WrongPassword!" });
    assert.equal(bad.status, 401, `attempt ${i} should be 401`);
  }
  const strike5 = await req(env, "POST", "/teachers/login", { email: "profa@uc.edu", password: "WrongPassword!" });
  assert.equal(strike5.status, 429, "5th failure must lock account with 429");
  // Even correct password is rejected during lockout
  const duringLock = await req(env, "POST", "/teachers/login", {
    email: "profa@uc.edu",
    password: "CorrectPassword123!",
  });
  assert.equal(duringLock.status, 429);
});

await check("24h single-use reset code clears lockout, rotates password, and cannot be reused", async () => {
  const db = createDb();
  const env = makeEnv(db);

  const reg = await req(env, "POST", "/teachers/register", {
    invite_code: "uc-invite-secret-v1",
    openrouter_api_key: "sk-or-teacher-r",
    label: "Prof Reset",
    email: "reset@uc.edu",
    password: "OldPassword123!",
  });
  assert.equal(reg.status, 200);
  const tid = reg.data.teacher_id;

  // Master issues 24h reset code
  const issued = await req(
    env,
    "POST",
    `/admin/teachers/${tid}/reset-password`,
    {},
    { "x-admin-token": "master-admin-token" },
  );
  assert.equal(issued.status, 200);
  assert.ok(issued.data.reset_code && issued.data.reset_code.length >= 16);

  // Teacher redeems reset code
  const done = await req(env, "POST", "/teachers/reset-password", {
    email: "reset@uc.edu",
    reset_code: issued.data.reset_code,
    new_password: "NewPassword456!",
  });
  assert.equal(done.status, 200);
  assert.ok(done.data.admin_token);

  // Reusing the same reset code fails
  const reuse = await req(env, "POST", "/teachers/reset-password", {
    email: "reset@uc.edu",
    reset_code: issued.data.reset_code,
    new_password: "ThirdPassword789!",
  });
  assert.equal(reuse.status, 401);

  // New password works, old password fails
  const oldLogin = await req(env, "POST", "/teachers/login", { email: "reset@uc.edu", password: "OldPassword123!" });
  assert.equal(oldLogin.status, 401);
  const newLogin = await req(env, "POST", "/teachers/login", { email: "reset@uc.edu", password: "NewPassword456!" });
  assert.equal(newLogin.status, 200);
});

await check("revoke kills all device tokens in env.DB, closes open packages in semester DB, rejects reset with 409", async () => {
  const primaryDb = createDb();
  const semDb = createDb();
  primaryDb._tables.db_meta.push({ key: "current_binding", value: "DB_2027SP" });
  const env = makeEnv(primaryDb, { DB_2027SP: semDb });

  const reg = await req(env, "POST", "/teachers/register", {
    invite_code: "uc-invite-secret-v1",
    openrouter_api_key: "sk-or-teacher-rev",
    label: "Prof Revoke",
    email: "revoke@uc.edu",
    password: "RevokePassword123!",
  });
  const login2 = await req(env, "POST", "/teachers/login", {
    email: "revoke@uc.edu",
    password: "RevokePassword123!",
  });
  const tid = reg.data.teacher_id;

  // Seed one open package for this teacher and one for another teacher in semester DB
  semDb._tables.packages.push({
    pkg: "rev-hw1",
    version: 1,
    text: SAMPLE_PKG,
    content_sha256: sha256(SAMPLE_PKG),
    status: "open",
    owner_id: tid,
    created_at: new Date().toISOString(),
  });
  semDb._tables.packages.push({
    pkg: "other-hw1",
    version: 1,
    text: SAMPLE_PKG,
    content_sha256: sha256(SAMPLE_PKG),
    status: "open",
    owner_id: "t_someone_else",
    created_at: new Date().toISOString(),
  });

  // Master revokes teacher
  const rev = await req(
    env,
    "POST",
    `/admin/teachers/${tid}/revoke`,
    {},
    { "x-admin-token": "master-admin-token" },
  );
  assert.equal(rev.status, 200);
  assert.equal(rev.data.closed_packages, 1);

  // Both device tokens are dead
  const c1 = await req(env, "GET", "/admin/packages", undefined, { "x-admin-token": reg.data.admin_token });
  const c2 = await req(env, "GET", "/admin/packages", undefined, { "x-admin-token": login2.data.admin_token });
  assert.equal(c1.status, 401);
  assert.equal(c2.status, 401);

  // Teacher's open package is now closed; other teacher's package stays open
  assert.equal(semDb._tables.packages[0].status, "closed");
  assert.equal(semDb._tables.packages[1].status, "open");

  // Reset password on revoked teacher returns HTTP 409
  const resetRev = await req(
    env,
    "POST",
    `/admin/teachers/${tid}/reset-password`,
    {},
    { "x-admin-token": "master-admin-token" },
  );
  assert.equal(resetRev.status, 409);
});

await check("1-case-per-request Worker-proxied trial uses teacher encrypted key and records telemetry owner_id", async () => {
  const db = createDb();
  const capturedAuth = [];
  const env = makeEnv(db, {
    __fetch: async (url, init) => {
      if (String(url).includes("/api/v1/key")) {
        return new Response(JSON.stringify({ data: { label: "ok" } }), { status: 200 });
      }
      capturedAuth.push(init.headers.Authorization);
      const body = JSON.parse(init.body);
      if (!body.response_format) {
        return new Response(
          JSON.stringify({
            model: "anthropic/claude-sonnet-5.5",
            choices: [{ message: { content: "[00:00] F equals V plus L at steady state." } }],
            usage: { cost: 0.0002 },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          model: "anthropic/claude-sonnet-5.5",
          choices: [{
            message: {
              content: JSON.stringify({
                completeness: 5,
                accuracy: 5,
                points: [],
                not_penalised: [],
                how_i_read_it: [],
                injection_flags: [],
              }),
            },
          }],
          usage: { prompt_tokens: 1200, completion_tokens: 40, cost: 0.0008 },
        }),
        { status: 200 },
      );
    },
  });

  const reg = await req(env, "POST", "/teachers/register", {
    invite_code: "uc-invite-secret-v1",
    openrouter_api_key: "sk-or-teacher-trial-only",
    label: "Prof Trial",
    email: "trial@uc.edu",
    password: "TrialPassword123!",
  });
  assert.equal(reg.status, 200);

  const res = await req(
    env,
    "POST",
    "/admin/packages/trial-case",
    { text: SAMPLE_PKG, case_id: "case1_mastered" },
    { "x-admin-token": reg.data.admin_token },
  );
  assert.equal(res.status, 200);
  assert.equal(res.data.case_id, "case1_mastered");
  assert.equal(res.data.passed, true);
  assert.equal(res.data.completeness, 5);
  assert.equal(res.data.accuracy, 5);
  assert.equal(res.data.text_sha256, sha256(SAMPLE_PKG));
  assert.deepEqual(capturedAuth, ["Bearer sk-or-teacher-trial-only", "Bearer sk-or-teacher-trial-only"]);
  assert.equal(db._tables.grading_telemetry.length, 1);
  assert.equal(db._tables.grading_telemetry[0].owner_id, reg.data.teacher_id);
});

console.log(`\nALL ${passed} P17 WORKER AUTH TESTS PASSED`);
