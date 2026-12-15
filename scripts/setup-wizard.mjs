#!/usr/bin/env node
// Best Take Setup Wizard — zero-dependency, local-only provisioning.
//
// Security invariants:
// - Binds strictly to 127.0.0.1 (never all interfaces).
// - Every POST /api/* requires the per-session random CSRF token.
// - Generated secrets are never printed, logged, or sent in any HTTP
//   response or HTML page. They travel only via wrangler secret put stdin
//   and into mode-0600 files under ~/best-take-secrets/ (outside git).
// - Tracked worker/wrangler.toml is never mutated; a temporary
//   wrangler.local.toml is written in the secrets directory instead.
// - If an hw-grading Worker already exists, setup refuses to overwrite
//   SIGNING_SECRET. The separate --rotate-tokens-only mode rotates only
//   ADMIN_TOKEN / GRADING_TOKEN and never touches SIGNING_SECRET.

import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const secretsDir =
  process.env.BEST_TAKE_SECRETS_DIR || join(homedir(), "best-take-secrets");
const rotateTokensOnly = process.argv.includes("--rotate-tokens-only");
const noOpen = process.argv.includes("--no-open");
const csrfToken = randomBytes(32).toString("hex");
const BOOTSTRAP_PROMPT =
  "I attached pkg-config.json and grade-config.json. Clone chetools/best-take, " +
  "run bash skills/bootstrap.sh, then node skills/doctor.mjs and confirm exit 0. " +
  "Register the grading-poll hook on ~/hooks/scripts/grading-poll.sh at a 15-second " +
  "interval, dry-run it, then enable it. Never print or commit any token or config contents.";

const PROGRESS_STEPS = [
  "Checking account", "Creating database", "Setting up tables",
  "Deploying grading server", "Locking secrets", "Testing connection",
  "Saving Muse files", "Deploying webapp",
];
let progress = { current: null, completed: [], done: false, error: null };
function setProgress(label) {
  if (progress.current && !progress.completed.includes(progress.current)) {
    progress.completed.push(progress.current);
  }
  progress.current = label;
}
function finishProgress(error = null) {
  if (!error && progress.current && !progress.completed.includes(progress.current)) {
    progress.completed.push(progress.current);
  }
  progress.current = null;
  progress.done = !error;
  progress.error = error;
}

function wranglerCommand() {
  if (process.env.SETUP_WIZARD_WRANGLER) {
    return { cmd: process.env.SETUP_WIZARD_WRANGLER, prefix: [] };
  }
  return { cmd: process.platform === "win32" ? "npx.cmd" : "npx", prefix: ["-y", "wrangler"] };
}

// Run wrangler capturing output. Output is never logged or returned to the
// browser (it can contain account identifiers); callers get only success
// plus internally-parsed values.
function runWrangler(args, { stdin = null, timeoutMs = 300000 } = {}) {
  const { cmd, prefix } = wranglerCommand();
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, [...prefix, ...args], {
      cwd: repoRoot,
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", () => {
      clearTimeout(timer);
      resolvePromise({ ok: false, code: -1, stdout, stderr });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ ok: code === 0, code, stdout, stderr });
    });
    if (stdin !== null) child.stdin.write(stdin);
    child.stdin.end();
  });
}

async function signedIn() {
  const r = await runWrangler(["whoami"], { timeoutMs: 60000 });
  return r.ok && !/not authenticated|not logged in/i.test(r.stdout + r.stderr);
}

async function existingWorker() {
  const r = await runWrangler(
    ["deployments", "list", "--name", "hw-grading"],
    { timeoutMs: 60000 },
  );
  if (r.ok) return true;
  if (/does not exist|not found|10007/i.test(r.stdout + r.stderr)) return false;
  return null; // inconclusive: fail closed in setup
}

function writeSecretFile(name, content) {
  mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
  const path = join(secretsDir, name);
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

function readJsonIfExists(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

async function smokeTest(workerUrl, adminToken, gradingToken) {
  const pending = await fetch(workerUrl + "/grading/pending", {
    headers: { "X-Grading-Token": gradingToken },
  });
  if (pending.status !== 200) throw new Error("smoke: /grading/pending");
  const packages = await fetch(workerUrl + "/admin/packages", {
    headers: { "X-Admin-Token": adminToken },
  });
  if (packages.status !== 200) throw new Error("smoke: /admin/packages");
}

async function setSecret(name, value, configPath) {
  const r = await runWrangler(
    ["secret", "put", name, "--config", configPath],
    { stdin: value },
  );
  if (!r.ok) throw new Error("secret put " + name);
}

async function runSetup({ deployPages }) {
  const steps = [];
  progress = { current: null, completed: [], done: false, error: null };
  setProgress("Checking account");
  if (!(await signedIn())) throw new Error("not signed in to Cloudflare");
  steps.push("signed-in");

  const pkgConfigPath = join(secretsDir, "pkg-config.json");
  const gradeConfigPath = join(secretsDir, "grade-config.json");
  const localTomlPath = join(secretsDir, "wrangler.local.toml");

  if (rotateTokensOnly) {
    // Rotate ONLY ADMIN_TOKEN / GRADING_TOKEN. SIGNING_SECRET is never read,
    // generated, or written in this mode.
    const pkg = readJsonIfExists(pkgConfigPath);
    const grade = readJsonIfExists(gradeConfigPath);
    if (!pkg?.worker || !grade?.worker || !existsSync(localTomlPath)) {
      throw new Error(
        "rotate-tokens-only needs existing config files and wrangler.local.toml in the secrets folder",
      );
    }
    const adminToken = randomBytes(32).toString("hex");
    const gradingToken = randomBytes(32).toString("hex");
    setProgress("Locking secrets");
    await setSecret("ADMIN_TOKEN", adminToken, localTomlPath);
    await setSecret("GRADING_TOKEN", gradingToken, localTomlPath);
    steps.push("tokens-rotated");
    setProgress("Testing connection");
    await smokeTest(pkg.worker, adminToken, gradingToken);
    steps.push("smoke-test");
    setProgress("Saving Muse files");
    writeSecretFile(
      "pkg-config.json",
      JSON.stringify({ ...pkg, adminToken }, null, 2) + "\n",
    );
    writeSecretFile(
      "grade-config.json",
      JSON.stringify({ ...grade, gradingToken }, null, 2) + "\n",
    );
    steps.push("configs-written");
    return { steps, worker: pkg.worker, pagesUrl: null, rotated: true };
  }

  const exists = await existingWorker();
  if (exists === true) {
    const err = new Error(
      "An hw-grading Worker already exists on this Cloudflare account. " +
        "Setup refuses to overwrite its SIGNING_SECRET (that would break " +
        "verification of every historical grade). To refresh only the " +
        "admin/grading tokens, re-run with --rotate-tokens-only.",
    );
    err.code = "EXISTING_WORKER";
    throw err;
  }
  if (exists === null) {
    throw new Error("could not confirm whether an hw-grading Worker exists; refusing to continue");
  }
  steps.push("no-existing-worker");

  const adminToken = randomBytes(32).toString("hex");
  const gradingToken = randomBytes(32).toString("hex");
  const signingSecret = randomBytes(32).toString("hex");

  setProgress("Creating database");
  // D1 database: create, or look up the id if it already exists.
  let databaseId = null;
  const created = await runWrangler(["d1", "create", "hw-grading"]);
  const uuidRe = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  databaseId = (created.stdout + created.stderr).match(uuidRe)?.[0] || null;
  if (!databaseId) {
    const info = await runWrangler(["d1", "info", "hw-grading", "--json"]);
    databaseId = (info.stdout + info.stderr).match(uuidRe)?.[0] || null;
  }
  if (!databaseId) throw new Error("D1 database creation");
  steps.push("d1-created");

  const trackedToml = readFileSync(join(repoRoot, "worker", "wrangler.toml"), "utf8");
  const compat =
    trackedToml.match(/compatibility_date\s*=\s*"([^"]+)"/)?.[1] || "2026-11-09";
  writeSecretFile(
    "wrangler.local.toml",
    [
      'name = "hw-grading"',
      `main = ${JSON.stringify(join(repoRoot, "worker", "worker.js"))}`,
      `compatibility_date = "${compat}"`,
      "workers_dev = true",
      "",
      "[[d1_databases]]",
      'binding = "DB"',
      'database_name = "hw-grading"',
      `database_id = "${databaseId}"`,
      "",
    ].join("\n"),
  );
  steps.push("local-config-written");

  setProgress("Setting up tables");
  const schema = await runWrangler([
    "d1", "execute", "hw-grading", "--remote",
    "--file=" + join(repoRoot, "worker", "schema.sql"),
    "--config", localTomlPath,
  ]);
  if (!schema.ok) throw new Error("applying worker/schema.sql");
  steps.push("schema-applied");

  setProgress("Deploying grading server");
  const deploy = await runWrangler(["deploy", "--config", localTomlPath]);
  if (!deploy.ok) throw new Error("deploying Worker");
  const workerUrl =
    (deploy.stdout + deploy.stderr).match(
      /https?:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:\.workers\.dev)?(?=[\s"']|$)/,
    )?.[0] || null;
  if (!workerUrl) throw new Error("deploying Worker (no URL reported)");
  steps.push("worker-deployed");

  setProgress("Locking secrets");
  await setSecret("ADMIN_TOKEN", adminToken, localTomlPath);
  await setSecret("GRADING_TOKEN", gradingToken, localTomlPath);
  await setSecret("SIGNING_SECRET", signingSecret, localTomlPath);
  steps.push("secrets-set");

  setProgress("Testing connection");
  await smokeTest(workerUrl, adminToken, gradingToken);
  steps.push("smoke-test");

  // Save Muse files immediately after the smoke test, BEFORE any optional
  // Pages deploy, so a Pages error can never leave a deployed Worker
  // without local configs (partial-failure lockout).
  setProgress("Saving Muse files");
  writeSecretFile(
    "pkg-config.json",
    JSON.stringify({ worker: workerUrl, adminToken }, null, 2) + "\n",
  );
  writeSecretFile(
    "grade-config.json",
    JSON.stringify({ worker: workerUrl, gradingToken, gradedBy: "primary" }, null, 2) + "\n",
  );
  steps.push("configs-written");

  let pagesUrl = null;
  let pagesError = null;
  if (deployPages) {
    setProgress("Deploying webapp");
    // Unique project name: bare "best-take" is a global pages.dev name that
    // will collide for every professor after the first.
    const projectName = "best-take-" + randomBytes(3).toString("hex");
    await runWrangler([
      "pages", "project", "create", projectName,
      "--production-branch", "main",
    ]); // ignore "already exists"
    // Prefer the combined bundle built by scripts/build-pages-bundle.mjs
    // (webapp/ at the root plus BestTake Record at record/) when it exists,
    // so a self-hosted copy also serves /record/; otherwise deploy webapp/
    // alone, as before.
    const bundleDir = join(repoRoot, ".pages-bundle");
    const deployDir = existsSync(join(bundleDir, "record", "index.html"))
      ? bundleDir
      : join(repoRoot, "webapp");
    const pages = await runWrangler([
      "pages", "deploy", deployDir,
      "--project-name", projectName, "--commit-dirty=true",
    ]);
    if (!pages.ok) {
      pagesError =
        "Your grading server and Muse files are ready, but deploying your " +
        "own copy of the student webapp to Cloudflare Pages failed. You can " +
        "use the shared student app instead; it works with your private server.";
    } else {
      pagesUrl =
        (pages.stdout + pages.stderr).match(/https:\/\/[A-Za-z0-9.-]+\.pages\.dev/)?.[0] ||
        `https://${projectName}.pages.dev`;
      steps.push("pages-deployed");
    }
  }

  return { steps, worker: workerUrl, pagesUrl, pagesError, rotated: false };
}

function pageHtml() {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Best Take Setup</title>
<style>
body{font-family:system-ui,sans-serif;max-width:640px;margin:2rem auto;padding:0 1rem;line-height:1.5;color:#1a1a1a}
section{border:1px solid #ddd;border-radius:12px;padding:1rem 1.25rem;margin:1rem 0}
button{background:#0b5fff;color:#fff;border:0;border-radius:8px;padding:.6rem 1.1rem;font-size:1rem;cursor:pointer}
button:disabled{background:#999}
.check{color:#137333;font-weight:600}
.err{color:#b3261e;white-space:pre-wrap}
code{background:#f1f1f1;padding:.1rem .35rem;border-radius:4px;word-break:break-all}
textarea{width:100%;height:6rem}
</style></head><body>
<h1>Best Take Setup</h1>
<p>This wizard runs only on your computer. It creates your grading server on
your own Cloudflare account and writes two small files for Muse. You never
see or handle any secret values.</p>
${rotateTokensOnly ? "<p><strong>Rotate-tokens-only mode:</strong> only the admin and grading tokens will be refreshed. Your signing secret is never touched.</p>" : ""}
<section><h2>Step 1 — Sign in to Cloudflare</h2>
<p id="signin-status">Checking…</p>
<button id="login">Sign in to Cloudflare</button>
<p>First run downloads Cloudflare's tool, ~30 s — that pause is normal.</p></section>
<section><h2>Step 2 — Build &amp; Secure My Server</h2>
<label><input type="checkbox" id="pages"> Also deploy my own copy of the student webapp to Cloudflare Pages (optional)</label>
<p>Most professors leave this off: the shared static app at <code>https://best-take.pages.dev/</code> works with any professor's private Worker via the <code>?w=</code> link Muse generates, so your students use that and only your grading server is private.</p>
<p><button id="setup">Build &amp; Secure My Server</button></p>
<p id="setup-status"></p><ul id="progress"></ul></section>
<section><h2>Step 3 — Get My 2 Muse Files</h2>
<p>Your files are in <code>${secretsDir}</code>:
<code>pkg-config.json</code> and <code>grade-config.json</code>.</p>
<p><button id="open-folder">Open that folder</button></p>
<p>Attach both files in Muse, then paste this prompt:</p>
<textarea id="prompt" readonly>${BOOTSTRAP_PROMPT}</textarea>
<p><button id="copy">Copy Muse prompt</button> <span id="copied"></span></p></section>
<section><h2>Your First 15 Minutes</h2>
<ol>
<li>Attach both files in Muse and paste the prompt above.</li>
<li>Tell Muse "Build my first homework package", then share the student link it gives you. Students record in-browser with BestTake Record — zero installs.</li>
<li>Review submissions in the Teacher Audit app (<code>audit-app/</code>).</li>
</ol></section>
<script>
const csrf = ${JSON.stringify(csrfToken)};
async function post(path, body) {
  const r = await fetch(path, {method:"POST",
    headers:{"Content-Type":"application/json","X-CSRF-Token":csrf},
    body: JSON.stringify(body || {})});
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || ("request failed: " + r.status));
  return data;
}
async function refreshSignin() {
  const el = document.getElementById("signin-status");
  try {
    const r = await fetch("/api/status"); const d = await r.json();
    el.innerHTML = d.signedIn ? '<span class="check">✓ Signed in to Cloudflare</span>'
      : "Not signed in yet.";
    document.getElementById("login").disabled = d.signedIn;
  } catch { el.textContent = "Could not check sign-in status."; }
}
document.getElementById("login").onclick = async (e) => {
  e.target.disabled = true;
  document.getElementById("signin-status").textContent =
    "A Cloudflare sign-in page should open in your browser…";
  try { await post("/api/login"); } catch (err) {
    document.getElementById("signin-status").innerHTML =
      '<span class="err">' + err.message + "</span>";
  }
  refreshSignin();
};
document.getElementById("setup").onclick = async (e) => {
  e.target.disabled = true;
  const el = document.getElementById("setup-status");
  el.textContent = "Building your server… this can take a minute.";
  const poll = setInterval(async () => {
    try {
      const d = await (await fetch("/api/progress")).json();
      document.getElementById("progress").innerHTML =
        d.completed.map(s => '<li><span class="check">✓</span> ' + s + "</li>").join("") +
        (d.current ? "<li>… " + d.current + "</li>" : "");
    } catch {}
  }, 1000);
  try {
    const d = await post("/api/setup",
      {deployPages: document.getElementById("pages").checked});
    clearInterval(poll);
    el.innerHTML = '<span class="check">✓ Done.</span> Server: <code>' + d.worker +
      "</code>" + (d.pagesUrl ? '<br>Student webapp: <code>' + d.pagesUrl + "</code>" : "") +
      (d.pagesError ? '<br><span class="err">' + d.pagesError + "</span>" : "") +
      "<br>Now do Step 3 below.";
  } catch (err) {
    clearInterval(poll);
    el.innerHTML = '<span class="err">' + err.message + "</span>";
    e.target.disabled = false;
  }
};
document.getElementById("open-folder").onclick = () => post("/api/open-folder").catch(() => {});
document.getElementById("copy").onclick = async () => {
  await navigator.clipboard.writeText(document.getElementById("prompt").value);
  document.getElementById("copied").textContent = "Copied ✓";
};
refreshSignin();
</script></body></html>`;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(body);
}

function csrfOk(req) {
  const given = req.headers["x-csrf-token"] || "";
  const a = Buffer.from(String(given));
  const b = Buffer.from(csrfToken);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req) {
  return new Promise((resolvePromise) => {
    let data = "";
    req.on("data", (d) => (data += d));
    req.on("end", () => {
      try {
        resolvePromise(data ? JSON.parse(data) : {});
      } catch {
        resolvePromise({});
      }
    });
  });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  try {
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(pageHtml());
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/progress") {
      sendJson(res, 200, { ...progress, steps: PROGRESS_STEPS });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/status") {
      sendJson(res, 200, { signedIn: await signedIn(), rotateTokensOnly });
      return;
    }
    if (req.method === "POST" && url.pathname.startsWith("/api/")) {
      if (!csrfOk(req)) {
        sendJson(res, 403, { error: "missing or invalid CSRF token" });
        return;
      }
      const body = await readBody(req);
      if (url.pathname === "/api/login") {
        const r = await runWrangler(["login"], { timeoutMs: 600000 });
        if (!r.ok) throw new Error("Cloudflare sign-in did not complete");
        sendJson(res, 200, { signedIn: await signedIn() });
        return;
      }
      if (url.pathname === "/api/setup") {
        try {
          const result = await runSetup({ deployPages: body.deployPages === true });
          finishProgress();
          sendJson(res, 200, result);
        } catch (err) {
          finishProgress(String(err.message || err));
          throw err;
        }
        return;
      }
      if (url.pathname === "/api/open-folder") {
        mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
        if (!process.env.SETUP_WIZARD_NO_OPEN_FOLDER) {
          const opener =
            platform() === "win32" ? "explorer"
            : platform() === "darwin" ? "open" : "xdg-open";
          spawn(opener, [secretsDir], { detached: true, stdio: "ignore" }).unref();
        }
        sendJson(res, 200, { opened: secretsDir });
        return;
      }
      sendJson(res, 404, { error: "not found" });
      return;
    }
    sendJson(res, 404, { error: "not found" });
  } catch (err) {
    // Error messages are wizard-authored and secret-free by construction.
    sendJson(res, err.code === "EXISTING_WORKER" ? 409 : 500, {
      error: String(err.message || err),
    });
  }
});

function openBrowser(url) {
  const opener =
    platform() === "win32" ? ["cmd", ["/c", "start", "", url]]
    : platform() === "darwin" ? ["open", [url]]
    : ["xdg-open", [url]];
  spawn(opener[0], opener[1], { detached: true, stdio: "ignore" }).unref();
}

const preferredPort = Number(process.env.SETUP_WIZARD_PORT || 8787);
function listen(port) {
  server.once("error", (err) => {
    if (err.code === "EADDRINUSE" && port !== 0) listen(0);
    else throw err;
  });
  server.listen(port, "127.0.0.1", () => {
    const actual = server.address().port;
    const url = `http://127.0.0.1:${actual}/`;
    console.log(`Best Take Setup Wizard: ${url}`);
    console.log(`Secrets folder: ${secretsDir}`);
    if (!noOpen) openBrowser(url);
  });
}
listen(preferredPort);
