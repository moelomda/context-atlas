import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("the source demo works offline without a build and leaves the caller's repository alone", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "atlas demo smoke-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const project = fileURLToPath(new URL("../", import.meta.url));
  for (const file of ["package.json", "scripts/demo.mjs", "scripts/source-loader.mjs", "src/core"]) {
    cpSync(path.join(project, file), path.join(root, file), { recursive: true });
  }
  const temp = path.join(root, "temp");
  mkdirSync(temp);
  const marker = path.join(temp, "keep.txt");
  writeFileSync(marker, "Unrelated file");
  const env = {
    ...process.env,
    NODE_DISABLE_COMPILE_CACHE: "1",
    TMPDIR: temp,
    TEMP: temp,
    TMP: temp,
    GIT_DIR: path.join(root, "unrelated.git"),
    GIT_WORK_TREE: root,
    npm_config_offline: "true",
  };
  Reflect.deleteProperty(env, "NODE_TEST_CONTEXT");
  const npm = process.env.npm_execpath;
  const args = npm ? [npm, "run", "demo"] : ["--experimental-transform-types", "--test", "--test-reporter=spec", "scripts/demo.mjs"];
  const output = execFileSync(process.execPath, args, { cwd: root, env, encoding: "utf8", windowsHide: true });
  assert.match(output, /review is simulated/);
  assert.match(output, /CURRENT +Allow 2 billing retries/);
  assert.match(output, /Allow 3 billing retries/);
  assert.match(output, /Old review: STALE.*Repository HEAD changed/);
  assert.match(output, /After sync: index at [0-9a-f]+, old review still STALE/);
  assert.match(output, /Handoff: BLOCKED before sync\. Index current, review still required after sync\./);
  assert.match(output, /handoff --since-review found 2 visible changes against [a-f0-9]{12}/);
  assert.match(output, /src\/billing\.mjs/);
  assert.match(output, /tests\/billing\.test\.mjs/);
  for (const line of output.split(/\r?\n/)) {
    if (/^(Synthetic test only|[123]\. | {3})/.test(line)) t.diagnostic(line);
  }
  assert.deepEqual(readdirSync(temp), ["keep.txt"]);
  assert.equal(existsSync(path.join(root, ".context-atlas")), false);
  assert.equal(existsSync(env.GIT_DIR), false);
  assert.equal(existsSync(path.join(root, "node_modules")), false);
});
