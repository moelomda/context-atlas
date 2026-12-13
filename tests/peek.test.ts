import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { peek } from "../src/core/peek.js";
import { createFixtureRepository, initializeFixture, removeFixture } from "./helpers.js";

const project = fileURLToPath(new URL("../", import.meta.url));
const cli = path.join(project, "dist/cli.js");
const fixtures: string[] = [];
afterEach(() => {
  while (fixtures.length) removeFixture(fixtures.pop() as string);
});

function fixture() {
  const root = createFixtureRepository();
  fixtures.push(root);
  return root;
}

function git(root: string, ...args: string[]) {
  execFileSync("git", ["-C", root, ...args], { stdio: "pipe", windowsHide: true });
}

function snapshot(root: string) {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .sort()
    .map((file) => {
      const location = path.join(root, file);
      const stat = lstatSync(location);
      return [file, stat.mode, stat.isFile() ? createHash("sha256").update(readFileSync(location)).digest("hex") : null];
    });
}

function run(root: string, args: string[], status = 0) {
  const result = spawnSync(process.execPath, [cli, "peek", ...args, "--repo", root], { encoding: "utf8", windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  if (status !== 0) {
    assert.equal(result.stdout, "");
    return result.stderr;
  }
  return result.stdout;
}

test("source peek runs offline without dependencies and cannot initialize a repository or follow inherited Git overrides", (t) => {
  const root = fixture();
  const copy = mkdtempSync(path.join(tmpdir(), "atlas peek no install-"));
  t.after(() => rmSync(copy, { recursive: true, force: true, maxRetries: 3 }));
  for (const file of ["package.json", "scripts/peek.mjs", "scripts/source-loader.mjs", "src"]) {
    cpSync(path.join(project, file), path.join(copy, file), { recursive: true });
  }
  const decoy = path.join(copy, "wrong.git");
  const env = {
    ...process.env,
    GIT_DIR: decoy,
    GIT_INDEX_FILE: path.join(copy, "wrong-index"),
    GIT_WORK_TREE: copy,
    NODE_DISABLE_COMPILE_CACHE: "1",
    npm_config_offline: "true",
  };
  const args = ["init billing", "--json"];
  const npm = process.env.npm_execpath;
  const entry = npm ? [npm, "run", "--silent", "peek", "--"] : ["--experimental-transform-types", "scripts/peek.mjs"];
  const before = snapshot(root);
  const output = execFileSync(process.execPath, [...entry, ...args, "--repo", root], {
    cwd: copy,
    env,
    encoding: "utf8",
    windowsHide: true,
  });
  const result = JSON.parse(output);
  assert.equal(result.scope, "tracked-path-preview");
  assert.equal(result.health, null);
  assert.deepEqual(result.navigation.files, ["src/payments/billing.ts"]);
  assert.deepEqual(result.navigation, JSON.parse(run(root, args)).navigation);
  assert.equal(existsSync(path.join(root, ".context-atlas")), false);
  assert.deepEqual(snapshot(root), before);
  for (const file of ["node_modules", "dist", "wrong-index", "wrong.git", ".context-atlas"])
    assert.equal(existsSync(path.join(copy, file)), false);
});

test("peek reads tracked names only, enforces policy and escapes interactive HTML", () => {
  const root = fixture();
  const secret = `sk-${"x".repeat(26)}`;
  const tracked = [
    "tests/billing.test.ts",
    "src/billing-only.ts",
    "src/billing-removed.ts",
    "dist/billing-stub.js",
    "src/billing-private.ts",
    "src/billing.key",
    `src/billing-${secret}.ts`,
  ];
  for (const file of tracked) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "never print this file body");
  }
  git(root, "add", "--force", "--", ...tracked);
  rmSync(path.join(root, "src/billing-removed.ts"));
  writeFileSync(path.join(root, "src/billing-untracked.ts"), "untracked");
  writeFileSync(path.join(root, ".atlasignore"), "src/billing-*.ts\n!src/billing-only.ts\n");
  const before = snapshot(root);
  const raw = run(root, ["change billing", "--json"]);
  const report = JSON.parse(raw);
  assert.deepEqual(report.navigation.files, ["src/payments/billing.ts", "src/billing-only.ts"]);
  assert.deepEqual(report.navigation.tests, ["tests/billing.test.ts"]);
  assert.equal(report.navigation.scanTruncated, false);
  assert.equal(report.navigation.omittedMatches, 0);
  assert.equal(report.health, null);
  const text = run(path.join(root, "src"), ["billing"]);
  assert.match(text, /^PREVIEW .*Tracked paths only/);
  const html = run(root, ['billing <img src=x onerror="alert(1)">', "--html"]);
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  assert.match(html, /Review status<\/dt><dd>Unchecked/);
  assert.match(html, /type="checkbox"/);
  assert.doesNotMatch(html, /<(?:script|img|link|iframe)\b/i);
  for (const body of [raw, text, html]) {
    assert.ok(!body.includes(root));
    assert.ok(!body.includes(secret));
    assert.doesNotMatch(body, /never print|billing-private|billing-removed|billing-untracked|billing\.key|billing-stub/);
  }
  assert.deepEqual(snapshot(root), before);
  assert.match(run(root, ["zzznomatch"]), /No matching paths/);
  assert.match(run(root, ["billing", "--json", "--html"], 1), /cannot be combined/);
  assert.match(run(root, ["billing", "--override", "anything"], 1), /does not accept --override/);
  assert.match(run(root, [secret], 1), /sensitive data/);
  assert.doesNotMatch(run(root, [secret], 1), /sk-xxx/);
});

test("peek refuses existing or damaged Atlas state instead of bypassing normal health checks", () => {
  const root = fixture();
  initializeFixture(root);
  const state = path.join(root, ".context-atlas");
  const before = snapshot(state);
  assert.match(run(root, ["billing", "--json"], 1), /Atlas state already exists.*handoff/);
  assert.deepEqual(snapshot(state), before);
  rmSync(path.join(state, "config.json"));
  assert.match(run(root, ["billing"], 1), /Atlas state already exists/);
});

test("peek rejects broken ignore policy and never follows a linked file or directory", (t) => {
  const root = fixture();
  const policy = path.join(root, ".atlasignore");
  writeFileSync(policy, "x".repeat(65537));
  assert.throws(() => peek(root, "billing"), /ignore/);
  if (process.platform === "win32") {
    t.diagnostic("Link checks require a platform with unprivileged symlink creation.");
    return;
  }
  rmSync(policy);
  symlinkSync("README.md", policy);
  assert.throws(() => peek(root, "billing"), /ignore/);
  rmSync(policy);
  const other = fixture();
  const payments = path.join(root, "src/payments");
  rmSync(payments, { recursive: true });
  symlinkSync(path.join(other, "src/payments"), payments, "dir");
  assert.deepEqual(peek(root, "billing").navigation.files, []);
  unlinkSync(payments);
  assert.ok(existsSync(path.join(other, "src/payments/billing.ts")));
  mkdirSync(payments);
  symlinkSync(path.join(other, "src/payments/billing.ts"), path.join(payments, "billing.ts"));
  assert.deepEqual(peek(root, "billing").navigation.files, []);
});

test("peek discloses a truncated inventory even if filtered paths fill the scan limit", () => {
  const root = fixture();
  const blob = execFileSync("git", ["-C", root, "rev-parse", "HEAD:README.md"], { encoding: "utf8", windowsHide: true }).trim();
  const entries = Array.from({ length: 50_001 }, (_, i) => `100644 ${blob}\tdist/entry-${String(i).padStart(6, "0")}\n`);
  execFileSync("git", ["-C", root, "update-index", "--index-info"], { input: entries.join(""), windowsHide: true });
  const result = peek(root, "billing");
  assert.equal(result.navigation.scanTruncated, true);
  assert.deepEqual(result.navigation.files, []);
  assert.match(run(root, ["billing"]), /scan reached its file limit/);
});
