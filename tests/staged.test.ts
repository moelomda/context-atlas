import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { initializeConfig } from "../src/core/config.js";
import { buildHandoff } from "../src/core/handoff.js";
import { syncRepository } from "../src/core/ingest.js";
import { ledgerPath } from "../src/core/ledger.js";
import { peek } from "../src/core/peek.js";
import { readIndex, selectStagedPaths } from "../src/core/staged.js";
import { createFixtureRepository, removeFixture } from "./helpers.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const file = "src/payments/billing.ts";
const other = "src/payments/orders.ts";
const billing = "tests/billing.test.ts";
const orders = "tests/orders.spec.ts";
const shared = "tests/limits.test.ts";

function fixture(t: TestContext) {
  const root = createFixtureRepository();
  t.after(() => removeFixture(root));
  return root;
}

function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: "pipe", windowsHide: true }).trim();
}

function write(root: string, name: string, body: string) {
  mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  writeFileSync(path.join(root, name), body);
}

function stage(root: string, body: string, ...paths: string[]) {
  for (const name of paths) write(root, name, body);
  git(root, "add", "--", ...paths);
}

function run(root: string, args: string[], status = 0) {
  const r = spawnSync(process.execPath, [cli, ...args, "--repo", root], { encoding: "utf8", windowsHide: true });
  assert.ifError(r.error);
  assert.equal(r.status, status, r.stderr);
  if (status === 1) assert.equal(r.stdout, "");
  return status === 1 ? r.stderr : r.stdout;
}

const preview = (root: string, history = false) => peek(root, "", { history, staged: true }).navigation;

test("staged suggestions use the Git index, distinguish tests, and ignore untracked or unstaged work", (t) => {
  const root = fixture(t);
  stage(root, "original", billing, other, orders);
  git(root, "commit", "-m", "Add example suite");
  assert.equal(preview(root).staged?.fileCount, 0);
  write(root, other, "only in working tree");
  write(root, billing, "only in working tree");
  write(root, "tests/billing.spec.ts", "untracked");
  stage(root, "changed", file);
  write(root, file, "local follow-up");
  const before = readFileSync(path.join(root, ".git", "index"));
  const result = preview(root);
  assert.deepEqual(result.files, [file]);
  assert.deepEqual(result.tests, [billing]);
  assert.deepEqual(result.staged?.tests, [{ path: billing, staged: false, related: [{ file, sharedChanges: null }] }]);
  assert.equal(result.staged?.testCount, 0);
  assert.equal(result.staged?.history, null);
  const args = ["peek", "--staged"];
  assert.match(run(root, args), /Not staged .*name match/);
  assert.equal(JSON.parse(run(path.join(root, "src"), [...args, "--json"])).health, null);
  assert.deepEqual(readFileSync(path.join(root, ".git", "index")), before);
  assert.equal(existsSync(path.join(root, ".context-atlas")), false);
  git(root, "add", billing);
  const after = preview(root);
  assert.equal(after.staged?.testCount, 1);
  assert.equal(after.staged?.tests[0]?.staged, true);
  assert.match(run(root, [...args, "--html"]), /Staged · .*name match/);
});

test("shared history links each staged file to a test once and keeps room for both name matches", (t) => {
  const root = fixture(t);
  stage(root, "old", file, other, shared);
  git(root, "commit", "-m", "Private subject");
  stage(root, "new", file, shared);
  git(root, "commit", "-m", "Private subject");
  stage(root, "tests", billing, orders);
  git(root, "commit", "-m", "Add suites");
  stage(root, "unpublished body", file, other);
  const plain = preview(root);
  assert.deepEqual(new Set(plain.tests), new Set([billing, orders]));
  const result = preview(root, true);
  assert.equal(result.staged?.history?.commitsScanned, 4);
  assert.deepEqual(result.tests, [orders, billing, shared]);
  assert.deepEqual(result.staged?.tests.find((test) => test.path === shared)?.related, [
    { file: other, sharedChanges: 1 },
    { file, sharedChanges: 2 },
  ]);
  for (const flag of [[], ["--json"], ["--html"]]) {
    const output = run(root, ["peek", "--staged", "--history", ...flag]);
    assert.doesNotMatch(output, /unpublished body|Private subject/);
    if (flag[0] !== "--json") assert.match(output, /2 shared commits/);
    assert.ok(!output.includes(root));
  }
});

test("an unborn branch, staged tests alone, missing additions and a changed index report distinct states", (t) => {
  const root = fixture(t);
  git(root, "checkout", "--orphan", "first");
  assert.ok(preview(root).files.includes(file));
  git(root, "commit", "-m", "New history");
  stage(root, "new", billing);
  const index = readIndex(root);
  assert.deepEqual(preview(root).files, []);
  assert.deepEqual(preview(root).staged?.tests, [{ path: billing, staged: true, related: [] }]);
  stage(root, "extra", other);
  assert.throws(() => selectStagedPaths(root, index, index.paths, false), /index changed/);
  rmSync(path.join(root, other));
  assert.deepEqual(preview(root).files, []);
  git(root, "rm", "--", file);
  write(root, "src/intent.ts", "intent only");
  git(root, "add", "--intent-to-add", "--", "src/intent.ts");
  assert.deepEqual(preview(root).files, []);
});

test("staged output suppresses unsafe and excluded names, bounds lists and escapes HTML", (t) => {
  const root = fixture(t);
  const secret = `sk-${"x".repeat(26)}`;
  const hidden = ["src/private.ts", "tests/billing.hidden.test.ts", "src/billing.key", `src/${secret}.ts`];
  write(root, ".atlasignore", "src/private.ts\ntests/billing.hidden.test.ts\n");
  const special = process.platform === "win32" ? "src/pay&roll.ts" : "src/pay<img>.ts";
  const related = process.platform === "win32" ? "tests/pay&roll.test.ts" : "tests/pay<img>.test.ts";
  stage(root, "do not print contents", file, special, related, ...hidden);
  if (process.platform !== "win32") {
    symlinkSync(path.join(root, file), path.join(root, "link.ts"));
    git(root, "add", "link.ts");
  }
  const html = run(root, ["peek", "--staged", "--html"]);
  assert.ok(html.includes(process.platform === "win32" ? "pay&amp;roll" : "pay&lt;img&gt;"));
  for (const output of [html, run(root, ["peek", "--staged"]), JSON.stringify(preview(root))]) {
    assert.doesNotMatch(output, /private\.ts|hidden\.test|billing\.key|sk-xxx|link\.ts|do not print contents/);
  }
  assert.doesNotMatch(html, /<img>|<script\b/);
  const names = Array.from({ length: 7 }, (_, i) => `src/task-${i}.ts`);
  stage(root, "more", ...names, ...names.map((n) => n.replace(".ts", ".test.ts")));
  const result = preview(root);
  assert.equal(result.files.length, 4);
  assert.equal(result.tests.length, 4);
  assert.equal(result.staged?.fileCount, 9);
  assert.equal(result.staged?.testCount, 8);
  assert.equal(result.staged?.omittedStaged, 9);
  for (const hint of result.staged?.tests ?? []) for (const ref of hint.related) assert.ok(result.files.includes(ref.file));
  assert.match(run(root, ["peek", "--staged"]), /9 other staged paths omitted/);
});

test("checked staged handoffs withhold suggestions behind both stale index and critical health gates", (t) => {
  const root = fixture(t);
  stage(root, "old test", billing);
  git(root, "commit", "-m", "Add tests");
  initializeConfig(root, "Fixture Shop");
  syncRepository(root);
  stage(root, "edited", file);
  const stale = buildHandoff(root, "", { staged: true, history: true });
  assert.equal(stale.navigation.available, false);
  assert.equal(stale.navigation.staged, undefined);
  assert.ok(!JSON.stringify(stale).includes(file));
  assert.match(run(root, ["peek", "--staged"], 1), /Atlas state already exists/);
  syncRepository(root);
  const blocked = buildHandoff(root, "", { staged: true });
  assert.ok(blocked.health.critical.includes("proposal-conflicts"));
  const redacted = run(root, ["handoff", "--staged", "--json"], 2);
  assert.ok(!redacted.includes(file));
  assert.equal(JSON.parse(redacted).navigation.staged, undefined);
});

test("a synchronized staged handoff shows suggestions in all formats and leaves both stores untouched", (t) => {
  const root = fixture(t);
  stage(root, "original", file, shared);
  git(root, "commit", "-m", "Change two paths");
  stage(root, "updated", file);
  const config = initializeConfig(root, "Fixture Shop");
  write(root, ".context-atlas/config.json", JSON.stringify({ ...config, maxCommits: 1 }));
  syncRepository(root);
  const db = ledgerPath(root);
  const index = path.join(root, ".git", "index");
  const before = [db, index].map((f) => readFileSync(f));
  const args = ["handoff", "--staged", "--history"];
  const report = JSON.parse(run(root, [...args, "--json"]));
  assert.equal(report.health.indexed, true);
  assert.deepEqual(report.navigation.tests, [shared]);
  assert.equal(report.navigation.staged.history.limit, 1);
  assert.deepEqual(report.navigation.staged.tests[0].related, [{ file, sharedChanges: 1 }]);
  assert.match(run(root, args), /1 shared commit/);
  assert.match(run(root, [...args, "--html"]), /Tests for staged changes/);
  assert.deepEqual(
    [db, index].map((f) => readFileSync(f)),
    before,
  );
});

test("staged handoffs resolve a checkout alias while still refusing links inside it", (t) => {
  const root = fixture(t);
  const alias = path.join(fixture(t), "linked checkout");
  symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
  stage(root, "implementation and test", file, billing);
  initializeConfig(root, "Fixture Shop");
  syncRepository(root);
  const direct = buildHandoff(root, "", { staged: true });
  const linked = buildHandoff(alias, "", { staged: true });
  assert.deepEqual(linked.navigation.files, [file]);
  assert.deepEqual(linked.navigation.tests, [billing]);
  assert.deepEqual(linked.navigation, direct.navigation);
  const index = readIndex(alias);
  const target = path.join(root, "tests");
  const outside = fixture(t);
  write(outside, "billing.test.ts", "outside the repository");
  rmSync(target, { recursive: true });
  symlinkSync(outside, target, process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(selectStagedPaths(alias, index, [file, billing], false).tests, []);
});

test("staged flags cannot silently replace a task or comparison scope", (t) => {
  const root = fixture(t);
  assert.match(run(root, ["peek", "--staged", "billing"], 1), /exactly 0 positional/);
  assert.match(run(root, ["handoff", "--since-review", "--staged"], 1), /cannot be combined/);
  assert.match(run(root, ["peek", "--staged=yes"], 1), /does not accept a value/);
  assert.match(run(root, ["health", "--staged"], 1), /does not accept --staged/);
  assert.match(run(root, ["peek", "--staged", "--html", "--json"], 1), /cannot be combined/);
});
