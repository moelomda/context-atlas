import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { initializeConfig } from "../src/core/config.js";
import { selectHandoffPaths } from "../src/core/navigation.js";
import { readCoChanges } from "../src/core/navigation-git.js";
import { peek } from "../src/core/peek.js";
import { createFixtureRepository, removeFixture } from "./helpers.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const file = "src/payments/billing.ts";
const related = "tests/limits.test.ts";
const hidden = "tests/private.test.ts";

function fixture(t: TestContext) {
  const root = createFixtureRepository();
  t.after(() => removeFixture(root));
  return root;
}

function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: "pipe", windowsHide: true }).trim();
}

function change(root: string, revision: string, ...names: string[]) {
  for (const name of names) {
    const target = path.join(root, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, `// body withheld ${revision}\n`);
  }
  git(root, "add", "--", ...names);
  git(root, "commit", "-m", `Private subject ${revision}`);
}

function run(root: string, args: string[], status = 0) {
  const p = spawnSync(process.execPath, [cli, ...args, "--repo", root], { encoding: "utf8", windowsHide: true });
  assert.ifError(p.error);
  assert.equal(p.status, status, p.stderr);
  if (status === 1) assert.equal(p.stdout, "");
  return status === 1 ? p.stderr : p.stdout;
}

test("a directory can name an implementation and its adjacent test in either direction", () => {
  const source = "pkg/startOfDay/index.ts";
  const testPath = "pkg/startOfDay/test.ts";
  const paths = [
    "src/getDay/index.ts",
    "src/dayParser.ts",
    "src/day/index.ts",
    "src/day/test.ts",
    "src/nextDay/index.ts",
    "pkg/fp/startOfDay/index.ts",
    "pkg/fixtures/startOfDay/test.ts",
    source,
    testPath,
  ];
  const result = selectHandoffPaths("Review startOfDay", paths);
  assert.equal(result.files[0], source);
  assert.equal(result.tests[0], testPath);
  assert.equal(result.focus, null);
  const forward = selectHandoffPaths(`./${source}`, paths);
  assert.equal(forward.focus, "file");
  assert.deepEqual(forward.files, [source]);
  assert.equal(forward.tests[0], testPath);
  const reverse = selectHandoffPaths(testPath.replaceAll("/", "\\"), paths);
  assert.equal(reverse.focus, "test");
  assert.deepEqual(reverse.tests, [testPath]);
  assert.equal(reverse.files[0], source);
  assert.deepEqual(selectHandoffPaths("src/missing.ts", paths).files, []);
  assert.deepEqual(selectHandoffPaths("src/missing.ts", paths).tests, []);
});

test("path matching favors the same package and omits snapshots, fixtures and unrelated extensions", () => {
  const source = "packages/shop/src/RateLimit.ts";
  const local = "packages/shop/__tests__/rate-limit.spec.ts";
  const paths = [
    source,
    local,
    "src/config.ts",
    "a/rate_limit_test.go",
    "tests/rate-limit.spec.ts.snap",
    "tests/__snapshots__/rate-limit.spec.ts.snap",
    "tests/fixtures/rate-limit.spec.ts",
  ];
  assert.deepEqual(selectHandoffPaths(source, paths).tests, [local, "a/rate_limit_test.go"]);
  assert.deepEqual(selectHandoffPaths(local, paths).files, [source]);
  assert.deepEqual(selectHandoffPaths(source, paths.toReversed()), selectHandoffPaths(source, paths));
  assert.deepEqual(
    selectHandoffPaths("tests/mcp.test.ts", ["tests/mcp.test.ts", "src/mcp/server.ts", "etc/.mcp.json"]).files[0],
    "src/mcp/server.ts",
  );
});

test("history is explicit, bounded and filtered by the current inventory in both directions", (t) => {
  const root = fixture(t);
  const removed = "tests/old.test.ts";
  change(root, "one", file, related, hidden, removed, "tests/fixtures/ignored.json");
  change(root, "two", file, related, hidden);
  rmSync(path.join(root, removed));
  writeFileSync(path.join(root, ".atlasignore"), `${hidden}\n`);
  const index = readFileSync(path.join(root, ".git/index"));
  const namesOnly = peek(root, file);
  assert.deepEqual(namesOnly.navigation.tests, []);
  assert.equal(namesOnly.navigation.history, null);
  const args = ["peek", file, "--history"];
  const raw = run(root, [...args, "--json"]);
  const report = JSON.parse(raw);
  assert.equal(report.health, null);
  assert.deepEqual(report.navigation.tests, [related]);
  assert.deepEqual(report.navigation.history, { limit: 250, commitsScanned: 3, coChanges: [{ path: related, count: 2 }] });
  const html = run(root, ["peek", related, "--history", "--html"]);
  assert.match(html, /Starting test[\s\S]*Files to inspect/);
  const text = run(root, args);
  for (const output of [text, html]) assert.match(output, /Changed together in 2 commits/);
  for (const output of [raw, html, text]) {
    assert.doesNotMatch(output, /Private subject|body withheld|private\.test|old\.test|fixtures/);
    assert.ok(!output.includes(root));
  }
  for (const task of ["billing", hidden, removed, "../billing.ts"]) {
    const error = run(root, ["peek", task, "--history"], 1);
    assert.match(error, /visible repository-relative/);
    assert.ok(!error.includes(task));
  }
  assert.match(run(root, ["peek", file, "--history=false"], 1), /does not accept a value/);
  assert.match(run(root, ["status", "--history"], 1), /does not accept --history/);
  assert.deepEqual(readFileSync(path.join(root, ".git/index")), index);
});

test("navigation isolates Git from invalid global configuration without mutating it", (t) => {
  const root = fixture(t);
  const home = fixture(t);
  const config = path.join(home, ".gitconfig");
  const invalid = "[not a valid config\n";
  writeFileSync(config, invalid);
  const env = { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };
  const control = spawnSync("git", ["-C", root, "rev-parse", "--show-toplevel"], { env, windowsHide: true });
  assert.ifError(control.error);
  assert.notEqual(control.status, 0);
  const result = spawnSync(process.execPath, [cli, "peek", file, "--history", "--repo", root, "--json"], {
    env,
    encoding: "utf8",
    windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.navigation.files, [file]);
  assert.equal(report.navigation.history.commitsScanned, 1);
  assert.equal(readFileSync(config, "utf8"), invalid);
  assert.ok(!result.stderr.includes(home));
});

test("history skips bulk changes, ignores filenames resembling Git records and honors the commit limit", (t) => {
  const root = fixture(t);
  const id = git(root, "rev-parse", "HEAD");
  change(root, "small", "A", "M", id, file, related);
  change(root, "bulk", file, related, ...Array.from({ length: 19 }, (_, i) => `batch/${i}.ts`));
  const visible = new Set([file, related]);
  assert.equal(readCoChanges(root, file, visible).counts.get(related), 1);
  assert.equal(readCoChanges(root, file, visible, "HEAD", 1).counts.size, 0);
  assert.equal(readCoChanges(root, file, visible, id).counts.size, 0);
  assert.throws(() => readCoChanges(root, file, visible, "--all"), /without --history/);
});

test("handoff respects the configured history limit and never surfaces co-changes when the index becomes stale", (t) => {
  const root = fixture(t);
  change(root, "one", file, related);
  change(root, "two", file, related);
  initializeConfig(root, "History fixture");
  const config = path.join(root, ".context-atlas/config.json");
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), maxCommits: 1 }));
  run(root, ["sync"]);
  const args = ["handoff", file, "--history", "--json"];
  const current = JSON.parse(run(root, args));
  assert.deepEqual(current.navigation.history, { limit: 1, commitsScanned: 1, coChanges: [{ path: related, count: 1 }] });
  change(root, "three", file, related);
  const response = spawnSync(process.execPath, [cli, ...args, "--repo", root], { encoding: "utf8", windowsHide: true });
  assert.ifError(response.error);
  const stale = JSON.parse(response.stdout);
  assert.equal(response.status, stale.health.verdict === "blocked" ? 2 : 0);
  assert.equal(stale.navigation.available, false);
  assert.equal(stale.navigation.history, null);
  assert.equal(stale.navigation.focus, null);
  assert.ok(!response.stdout.includes(related));
});
