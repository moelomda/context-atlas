import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { AtlasDatabase } from "../src/core/database.js";
import { buildHandoff } from "../src/core/handoff.js";
import { syncRepository } from "../src/core/ingest.js";
import { ledgerPath } from "../src/core/ledger.js";
import { approveProposal, createProposal, listProposals, rejectProposal } from "../src/core/proposals.js";
import { queryAssertions } from "../src/core/temporal.js";
import { startWebServer } from "../src/web/server.js";
import { commitFile, createFixtureRepository, initializeFixture, removeFixture } from "./helpers.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const file = "src/payments/billing.ts";
const actor = "human:comparison-fixture";
const note = "Simulated review inside a disposable test repository.";
const compare = (root: string, task = "") => buildHandoff(root, task, { sinceReview: true });
function fixture(t: TestContext) {
  const root = createFixtureRepository();
  t.after(() => removeFixture(root));
  initializeFixture(root);
  return root;
}
function pending(root: string) {
  const [proposal] = listProposals(root, "pending");
  assert.ok(proposal);
  return proposal;
}
function review(root: string) {
  return approveProposal(root, pending(root).id, note, actor);
}
function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: "pipe", windowsHide: true }).trim();
}
function run(root: string, args: string[], status = 0) {
  const result = spawnSync(process.execPath, [cli, ...args, "--repo", root], { encoding: "utf8", windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr || result.stdout.slice(0, 250));
  if (status === 1) assert.equal(result.stdout, "");
  return status === 1 ? result.stderr : result.stdout;
}

test("reachable evidence cannot carry an old overview through a new commit or resynchronization", (t) => {
  const root = fixture(t);
  const original = pending(root);
  commitFile(root, file, "// second version", "Change billing");
  const before = readFileSync(ledgerPath(root));
  assert.throws(() => review(root), /different or unrecorded repository snapshot/);
  assert.deepEqual(readFileSync(ledgerPath(root)), before);
  const id = syncRepository(root).proposalsCreated[0];
  assert.ok(id);
  rejectProposal(root, id, note, actor);
  assert.equal(pending(root).id, original.id);
  const state = readFileSync(ledgerPath(root));
  assert.match(run(root, ["approve", original.id, "--actor", actor, "--note", note], 1), /Synchronize and review a fresh proposal/);
  assert.deepEqual(readFileSync(ledgerPath(root)), state);
  assert.equal(pending(root).id, original.id);
  assert.deepEqual(queryAssertions(root, { predicate: "project.overview" }), []);
  rejectProposal(root, original.id, note, actor);
  syncRepository(root);
  assert.notEqual(pending(root).id, original.id);
  review(root);
  assert.equal(compare(root).health.overview, "current");
});

test("handwritten overview snapshots come from Atlas and changes in local files or extraction policy block acceptance", (t) => {
  const root = fixture(t);
  const first = pending(root);
  rejectProposal(root, first.id, note, actor);
  const manual = createProposal(root, {
    kind: "context_update",
    title: "Human draft",
    summary: "Check the limits.",
    evidenceIds: first.evidenceIds,
    payload: { observedRepositoryEvidenceId: "forged", observedGuidanceWatermark: "forged" },
  });
  assert.equal(manual.payload.observedRepositoryEvidenceId, first.payload.observedRepositoryEvidenceId);
  assert.equal(manual.payload.observedGuidanceWatermark, first.payload.observedGuidanceWatermark);
  const prior = readFileSync(path.join(root, file));
  writeFileSync(path.join(root, file), "// unsaved");
  assert.throws(() => review(root), /different or unrecorded/);
  writeFileSync(path.join(root, file), prior);
  writeFileSync(path.join(root, ".atlasignore"), "private/**\n");
  assert.throws(() => review(root), /different or unrecorded/);
  assert.equal(pending(root).status, "pending");
  rmSync(path.join(root, ".atlasignore"));
  review(root);
  assert.equal(compare(root).health.overview, "current");
});

test("since-review follows the last human review across two syncs, hides conflicts, and resets only on a fresh approval", (t) => {
  const root = fixture(t);
  const before = git(root, "rev-parse", "HEAD");
  assert.deepEqual(compare(root).comparison, { status: "no-review" });
  review(root);
  const clean = compare(root).comparison;
  assert.ok(clean?.status === "compared");
  assert.equal(clean.visibleCount, 0);
  commitFile(root, file, "// first update", "Modify billing");
  const blocked = JSON.parse(run(root, ["handoff", "--since-review", "--json"], 2));
  assert.deepEqual(blocked.comparison, { status: "withheld" });
  assert.equal(blocked.navigation.available, false);
  assert.ok(!JSON.stringify(blocked).includes(file));
  syncRepository(root);
  const superseded = pending(root);
  const testPath = "tests/billing.test.ts";
  commitFile(root, testPath, "// verify", "Check billing");
  syncRepository(root);
  const conflict = compare(root);
  assert.ok(conflict.health.critical.includes("proposal-conflicts"));
  assert.deepEqual(conflict.comparison, { status: "withheld" });
  rejectProposal(root, superseded.id, note, actor);
  const ledger = readFileSync(ledgerPath(root));
  const report = compare(root);
  assert.ok(report.comparison?.status === "compared");
  assert.ok(!report.health.critical.includes("proposal-conflicts"));
  assert.equal(report.health.pendingProposals, 1);
  assert.equal(report.comparison.reviewedHead, before);
  assert.equal(report.comparison.visibleCount, 2);
  assert.deepEqual(report.comparison.changes, [
    { path: file, committed: "modified", local: false },
    { path: testPath, committed: "added", local: false },
  ]);
  assert.equal(report.health.overview, "not current");
  const text = run(root, ["handoff", "--since-review"]);
  assert.ok(text.includes(before.slice(0, 12)));
  assert.match(text, /billing\.ts" \(Modified\)/);
  assert.match(text, /billing\.test\.ts" \(Added\)/);
  const html = run(root, ["handoff", "--since-review", "--html"]);
  assert.match(html, /Reviewed commit/);
  assert.doesNotMatch(html, /<script\b|<a\b|<iframe\b/);
  assert.deepEqual(readFileSync(ledgerPath(root)), ledger);
  review(root);
  const reset = compare(root);
  assert.ok(reset.comparison?.status === "compared");
  assert.equal(reset.comparison.reviewedHead, git(root, "rev-parse", "HEAD"));
  assert.equal(reset.comparison.visibleCount, 0);
  assert.equal(reset.health.overview, "current");
});

test("changed inventory honors current exclusions, omits deleted names and limits every view including JSON", (t) => {
  const root = fixture(t);
  review(root);
  rmSync(path.join(root, "README.md"));
  const secret = `sk-${"x".repeat(26)}`;
  writeFileSync(path.join(root, ".atlasignore"), "src/private/**\n");
  for (const name of [
    "src/private/payout.ts",
    "src/payout.key",
    `src/${secret}.ts`,
    ...Array.from({ length: 6 }, (_, i) => `src/task-${i}.ts`),
  ]) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), "never include source bodies");
  }
  git(root, "add", "--force", "--", "src", "README.md");
  git(root, "commit", "-m", "Change visible and excluded files");
  syncRepository(root);
  const report = compare(root);
  assert.ok(report.comparison?.status === "compared");
  assert.equal(report.comparison.policyChanged, true);
  assert.equal(report.comparison.visibleCount, 6);
  assert.equal(report.comparison.changes.length, 4);
  assert.equal(report.navigation.omittedMatches, 2);
  assert.deepEqual(report.comparison.changes.map((c) => c.path).sort(), [...report.navigation.files].sort());
  assert.doesNotMatch(JSON.stringify(report), /README|never include|payout|private|sk-xxx/);
  const task = compare(root, "task-4");
  assert.equal(task.navigation.files[0], "src/task-4.ts");
  const noResult = compare(root, "unmatched");
  assert.ok(noResult.comparison?.status === "compared");
  assert.equal(noResult.comparison.visibleCount, 6);
  assert.deepEqual(noResult.comparison.changes, []);
  assert.deepEqual(noResult.navigation.files, []);
});

test("working-tree changes remain separate from commits and a dirty review never invents historical file contents", (t) => {
  const root = fixture(t);
  review(root);
  const head = git(root, "rev-parse", "HEAD");
  writeFileSync(path.join(root, file), "// uncommitted secret body");
  writeFileSync(path.join(root, "new.ts"), "// untracked");
  syncRepository(root);
  const report = compare(root);
  assert.ok(report.comparison?.status === "compared");
  assert.equal(report.comparison.reviewedHead, head);
  assert.equal(report.comparison.workingTreeChanged, true);
  assert.equal(report.comparison.currentDirty, true);
  assert.deepEqual(report.comparison.changes.map((c) => c.path).sort(), ["new.ts", file]);
  assert.ok(report.comparison.changes.every((c) => c.local && c.committed === null));
  review(root);
  const latest = compare(root);
  assert.ok(latest.comparison?.status === "compared");
  assert.equal(latest.comparison.reviewedDirty, true);
  assert.equal(latest.comparison.workingTreeChanged, false);
  assert.equal(latest.comparison.visibleCount, 0);
  assert.match(run(root, ["handoff", "--since-review"]), /earlier contents cannot be reconstructed/);
});

test("a review before the first commit cannot masquerade as an empty diff", (t) => {
  const root = createFixtureRepository();
  t.after(() => removeFixture(root));
  git(root, "checkout", "--orphan", "brand-new");
  initializeFixture(root);
  review(root);
  const report = compare(root);
  assert.deepEqual(report.comparison, { status: "unavailable" });
  assert.equal(report.navigation.available, false);
  assert.deepEqual(report.navigation.files, []);
});

test("legacy pending snapshots require refresh and a missing review anchor never falls back to the last sync", (t) => {
  const root = fixture(t);
  const item = pending(root);
  const payload = { ...item.payload };
  delete payload.observedRepositoryEvidenceId;
  const db = new AtlasDatabase(root);
  try {
    db.db.prepare("UPDATE proposals SET payload_json=? WHERE id=?").run(JSON.stringify(payload), item.id);
  } finally {
    db.close();
  }
  assert.throws(() => review(root), /different or unrecorded/);
  const newId = syncRepository(root).proposalsCreated[0];
  assert.ok(newId);
  rejectProposal(root, item.id, note, actor);
  review(root);
  const older = new AtlasDatabase(root);
  try {
    const narrative = older.getEntity("narrative:project-overview");
    assert.ok(narrative);
    delete narrative.payload.reviewedAssertionId;
    older.db.prepare("UPDATE entities SET payload_json=? WHERE id=?").run(JSON.stringify(narrative.payload), narrative.id);
  } finally {
    older.close();
  }
  const report = compare(root);
  assert.deepEqual(report.comparison, { status: "unrecorded" });
  assert.equal(report.navigation.available, false);
  assert.match(run(root, ["handoff", "--since-review"]), /no verified comparison point/);
  assert.match(run(root, ["peek", "billing", "--since-review"], 1), /does not accept --since-review/);
  assert.match(run(root, ["handoff", "--since-review=false"], 1), /does not accept a value/);
});

test("dashboard warns about outdated snapshots and rejects approval even after loading an earlier workspace", async (t) => {
  const root = fixture(t);
  const item = pending(root);
  const { server, url } = await startWebServer(root, { port: 0 });
  t.after(() => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))));
  const workspace = async () => {
    const r = await fetch(`${url}/api/v1/review-workspace`);
    assert.equal(r.status, 200);
    const result = (await r.json()) as {
      data: { conflictGroups: Array<{ proposals: Array<{ evidenceReady: boolean; snapshotWarning: string | null }> }> };
    };
    return result.data.conflictGroups[0]?.proposals[0];
  };
  assert.equal((await workspace())?.evidenceReady, true);
  const request = (endpoint: string, body: object, token?: string) =>
    fetch(`${url}/api/v1/${endpoint}`, {
      method: "POST",
      headers: { Origin: url, "Content-Type": "application/json", ...(token ? { "X-Context-Atlas-Session": token } : {}) },
      body: JSON.stringify(body),
    });
  const bootstrap = await request("review-session", {});
  const session = (await bootstrap.json()) as { data: { token: string } };
  commitFile(root, file, "// changed", "Update payment code");
  const changed = await workspace();
  assert.equal(changed?.evidenceReady, false);
  assert.match(changed?.snapshotWarning ?? "", /Synchronize/);
  const res = await request(`proposals/${item.id}/approve`, { actor, rationale: note }, session.data.token);
  assert.equal(res.status, 409);
  assert.match(await res.text(), /overview_snapshot_changed/);
  assert.equal(pending(root).id, item.id);
  const rejection = await request(`proposals/${item.id}/reject`, { actor, rationale: note }, session.data.token);
  assert.equal(rejection.status, 200);
});
