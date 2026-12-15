#!/usr/bin/env node
// Tests for setup-wizard.mjs using a mocked wrangler shim.
// Asserts: 127.0.0.1 binding, CSRF rejection, mocked end-to-end setup with
// mode-0600 configs, existing-worker SIGNING_SECRET guard, rotate-tokens-only
// never touching SIGNING_SECRET, and zero generated secret values in any
// HTTP response or wizard stdout/stderr.

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log("PASS", name); }
  else { failed++; console.log("FAIL", name); }
}

// --- Mock grading Worker (smoke-test target) ---
const smokeHits = [];
const mockWorker = createServer((req, res) => {
  smokeHits.push({ path: req.url, headers: req.headers });
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end("[]");
});
await new Promise((r) => mockWorker.listen(0, "127.0.0.1", r));
const mockWorkerUrl = `http://127.0.0.1:${mockWorker.address().port}`;

// --- Mock wrangler shim ---
const workDir = mkdtempSync(join(tmpdir(), "setup-wizard-test-"));
const shimPath = join(workDir, "mock-wrangler.mjs");
writeFileSync(shimPath, `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync, existsSync } from "node:fs";
const args = process.argv.slice(2);
const statePath = process.env.MOCK_STATE;
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : {};
appendFileSync(process.env.MOCK_CALLS, args.join(" ") + "\\n");
let stdin = "";
process.stdin.on("data", (d) => (stdin += d));
process.stdin.on("end", () => {
  const joined = args.join(" ");
  if (args[0] === "whoami") { console.log("You are logged in."); return; }
  if (args[0] === "login") { console.log("Logged in."); return; }
  if (joined.startsWith("deployments list")) {
    if (state.existingWorker) { console.log("Version(s): (100%) abc"); }
    else { console.error("This Worker does not exist on your account. [code: 10007]"); process.exitCode = 1; }
    return;
  }
  if (joined.startsWith("d1 create")) {
    console.log('database_id = "11111111-2222-3333-4444-555555555555"'); return;
  }
  if (joined.startsWith("d1 execute")) { console.log("Executed."); return; }
  if (args[0] === "deploy") { console.log("Deployed " + process.env.MOCK_WORKER_URL); return; }
  if (joined.startsWith("secret put")) {
    writeFileSync(process.env.MOCK_CAPTURE + "-" + args[2], stdin);
    console.log("Secret set."); return;
  }
  if (joined.startsWith("pages project create")) { console.log("Created."); return; }
  if (joined.startsWith("pages deploy")) {
    if (state.pagesFail) { console.error("pages boom"); process.exitCode = 1; return; }
    const proj = args[args.indexOf("--project-name") + 1] || "best-take";
    console.log("Deployed https://" + proj + ".pages.dev"); return;
  }
  console.error("mock: unhandled " + joined); process.exitCode = 1;
});
`);
chmodSync(shimPath, 0o755);

const trackedTomlHash = createHash("sha256")
  .update(readFileSync(join(repoRoot, "worker", "wrangler.toml")))
  .digest("hex");

async function startWizard({ secretsDir, state, extraArgs = [] }) {
  const statePath = join(workDir, `state-${Math.random()}.json`);
  const callsPath = join(workDir, `calls-${Math.random()}.log`);
  const capturePrefix = join(workDir, `capture-${Math.random()}`);
  writeFileSync(statePath, JSON.stringify(state));
  writeFileSync(callsPath, "");
  const child = spawn(
    process.execPath,
    [join(repoRoot, "scripts", "setup-wizard.mjs"), "--no-open", ...extraArgs],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        BEST_TAKE_SECRETS_DIR: secretsDir,
        SETUP_WIZARD_WRANGLER: shimPath,
        SETUP_WIZARD_PORT: "0",
        SETUP_WIZARD_NO_OPEN_FOLDER: "1",
        MOCK_STATE: statePath,
        MOCK_CALLS: callsPath,
        MOCK_CAPTURE: capturePrefix,
        MOCK_WORKER_URL: mockWorkerUrl,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const base = await new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error("wizard did not start")), 10000);
    child.stdout.on("data", () => {
      const m = stdout.match(/http:\/\/127\.0\.0\.1:\d+\//);
      if (m) { clearTimeout(timer); resolvePromise(m[0].replace(/\/$/, "")); }
    });
  });
  const page = await (await fetch(base + "/")).text();
  const csrf = page.match(/const csrf = "([0-9a-f]+)"/)?.[1];
  return {
    child, base, page, csrf, callsPath, capturePrefix,
    output: () => stdout + stderr,
    captured: (name) =>
      existsSync(`${capturePrefix}-${name}`)
        ? readFileSync(`${capturePrefix}-${name}`, "utf8") : null,
    calls: () => readFileSync(callsPath, "utf8"),
  };
}

async function post(wiz, path, body, csrf) {
  const r = await fetch(wiz.base + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(csrf ? { "X-CSRF-Token": csrf } : {}),
    },
    body: JSON.stringify(body || {}),
  });
  return { status: r.status, text: await r.text() };
}

// --- Scenario 1: fresh end-to-end setup ---
const secrets1 = join(workDir, "secrets1");
const wiz1 = await startWizard({ secretsDir: secrets1, state: { existingWorker: false } });
check("wizard binds 127.0.0.1", wiz1.base.startsWith("http://127.0.0.1:"));
check("page shows 3 steps", /Step 1/.test(wiz1.page) && /Step 2/.test(wiz1.page) && /Step 3/.test(wiz1.page));
check("CSRF token issued in page", Boolean(wiz1.csrf));

const noCsrf = await post(wiz1, "/api/setup", { deployPages: true }, null);
check("POST without CSRF rejected 403", noCsrf.status === 403);
const badCsrf = await post(wiz1, "/api/setup", { deployPages: true }, "deadbeef");
check("POST with wrong CSRF rejected 403", badCsrf.status === 403);

const setup = await post(wiz1, "/api/setup", { deployPages: true }, wiz1.csrf);
check("mocked setup succeeds", setup.status === 200);
const setupData = JSON.parse(setup.text);
check("setup reports worker URL", setupData.worker === mockWorkerUrl);
check("opted-in pages uses unique project name",
  /https:\/\/best-take-[0-9a-f]{6}\.pages\.dev/.test(setupData.pagesUrl || ""));
check("pages project create uses unique name, never bare best-take",
  /pages project create best-take-[0-9a-f]{6}/.test(wiz1.calls()) &&
  !/pages (project create|deploy).*--project-name best-take(\s|$)/.test(wiz1.calls()));

const pkg = JSON.parse(readFileSync(join(secrets1, "pkg-config.json"), "utf8"));
const grade = JSON.parse(readFileSync(join(secrets1, "grade-config.json"), "utf8"));
check("pkg config worker matches", pkg.worker === mockWorkerUrl);
check("grade config worker matches", grade.worker === mockWorkerUrl);
for (const f of ["pkg-config.json", "grade-config.json", "wrangler.local.toml"]) {
  check(`${f} mode 0600`, (statSync(join(secrets1, f)).mode & 0o777) === 0o600);
}
const admin = wiz1.captured("ADMIN_TOKEN");
const grading = wiz1.captured("GRADING_TOKEN");
const signing = wiz1.captured("SIGNING_SECRET");
check("all 3 secrets set via stdin", Boolean(admin && grading && signing));
check("secrets are 64-char hex", [admin, grading, signing].every((s) => /^[0-9a-f]{64}$/.test(s)));
check("config tokens match secret-put values",
  pkg.adminToken === admin && grade.gradingToken === grading);
check("smoke tests hit pending + packages",
  smokeHits.some((h) => h.path === "/grading/pending") &&
  smokeHits.some((h) => h.path === "/admin/packages"));
check("schema applied via wrangler", /d1 execute hw-grading/.test(wiz1.calls()));
check("pages deploy ran", /pages deploy/.test(wiz1.calls()));

const allResponses = wiz1.page + setup.text + noCsrf.text + badCsrf.text;
for (const [name, value] of [["ADMIN_TOKEN", admin], ["GRADING_TOKEN", grading], ["SIGNING_SECRET", signing]]) {
  check(`${name} absent from HTTP responses`, !allResponses.includes(value));
  check(`${name} absent from wizard stdout/stderr`, !wiz1.output().includes(value));
}
wiz1.child.kill();

// --- Scenario 2: existing Worker guard ---
const secrets2 = join(workDir, "secrets2");
const wiz2 = await startWizard({ secretsDir: secrets2, state: { existingWorker: true } });
const guarded = await post(wiz2, "/api/setup", { deployPages: false }, wiz2.csrf);
check("existing worker setup refused 409", guarded.status === 409);
check("guard message names SIGNING_SECRET", /SIGNING_SECRET/.test(guarded.text));
check("guard set no secrets",
  !wiz2.captured("ADMIN_TOKEN") && !wiz2.captured("GRADING_TOKEN") && !wiz2.captured("SIGNING_SECRET"));
check("guard wrote no configs", !existsSync(join(secrets2, "pkg-config.json")));
wiz2.child.kill();

// --- Scenario 3: rotate-tokens-only never touches SIGNING_SECRET ---
const wiz3 = await startWizard({
  secretsDir: secrets1, state: { existingWorker: true },
  extraArgs: ["--rotate-tokens-only"],
});
const rotated = await post(wiz3, "/api/setup", { deployPages: false }, wiz3.csrf);
check("rotate-tokens-only succeeds", rotated.status === 200);
check("rotate set new admin/grading tokens",
  Boolean(wiz3.captured("ADMIN_TOKEN")) && wiz3.captured("ADMIN_TOKEN") !== admin &&
  Boolean(wiz3.captured("GRADING_TOKEN")) && wiz3.captured("GRADING_TOKEN") !== grading);
check("rotate never touched SIGNING_SECRET", wiz3.captured("SIGNING_SECRET") === null);
const pkgAfter = JSON.parse(readFileSync(join(secrets1, "pkg-config.json"), "utf8"));
check("rotate updated config token", pkgAfter.adminToken === wiz3.captured("ADMIN_TOKEN"));
check("rotated secrets absent from responses/output",
  !rotated.text.includes(wiz3.captured("ADMIN_TOKEN")) &&
  !wiz3.output().includes(wiz3.captured("ADMIN_TOKEN")));


// --- Regression guards: seam bugs + professor UX ---
const wizardSource = readFileSync(join(repoRoot, "scripts", "setup-wizard.mjs"), "utf8");
check("default npx args include -y (no interactive hang)",
  /prefix:\s*\["-y",\s*"wrangler"\]/.test(wizardSource));
check("pages checkbox defaults unchecked with shared-app explanation",
  !/id="pages" checked/.test(wiz3.page) && /best-take\.pages\.dev/.test(wiz3.page));
check("first-run download note shown", /First run downloads/.test(wiz3.page));
check("Your First 15 Minutes card shown",
  /Your First 15 Minutes/.test(wiz3.page) && /Build my first homework package/.test(wiz3.page) &&
  /Teacher Audit/.test(wiz3.page));

const progressRes = await fetch(wiz3.base + "/api/progress");
const progressText = await progressRes.text();
check("progress endpoint 200 with milestones",
  progressRes.status === 200 && /Checking account/.test(progressText) &&
  /Saving Muse files/.test(progressText));
check("progress contains no secrets",
  ![admin, grading, signing].some((s) => progressText.includes(s)));
wiz3.child.kill();

// Default setup (no deployPages field) must skip Pages entirely.
const secrets4 = join(workDir, "secrets4");
const wiz4 = await startWizard({ secretsDir: secrets4, state: { existingWorker: false } });
const defaultSetup = await post(wiz4, "/api/setup", {}, wiz4.csrf);
check("default setup succeeds without pages", defaultSetup.status === 200);
check("default setup skips pages deploy", !/pages deploy/.test(wiz4.calls()));
check("default setup still writes configs",
  existsSync(join(secrets4, "pkg-config.json")) && existsSync(join(secrets4, "grade-config.json")));
wiz4.child.kill();

// Pages failure must not lock out: configs already written before Pages.
const secrets5 = join(workDir, "secrets5");
const wiz5 = await startWizard({
  secretsDir: secrets5, state: { existingWorker: false, pagesFail: true },
});
const pagesFailSetup = await post(wiz5, "/api/setup", { deployPages: true }, wiz5.csrf);
check("pages failure still returns success with warning",
  pagesFailSetup.status === 200 && /pages/i.test(pagesFailSetup.text));
check("configs exist despite pages failure",
  existsSync(join(secrets5, "pkg-config.json")) && existsSync(join(secrets5, "grade-config.json")));
check("configs mode 0600 despite pages failure",
  (statSync(join(secrets5, "pkg-config.json")).mode & 0o777) === 0o600);
wiz5.child.kill();

// --- Tracked config untouched ---
const afterHash = createHash("sha256")
  .update(readFileSync(join(repoRoot, "worker", "wrangler.toml")))
  .digest("hex");
check("tracked worker/wrangler.toml unmutated", afterHash === trackedTomlHash);

mockWorker.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
