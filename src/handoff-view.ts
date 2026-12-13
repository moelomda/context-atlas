import { readFileSync } from "node:fs";
import type { Handoff, HealthSummary } from "./core/handoff.js";
import type { Peek } from "./core/peek.js";

const previewNote = "Tracked paths only. Atlas has not checked health or review status.";
const scope = "File names are navigation hints. Check the current code and tests.";
const hidden = "File suggestions withheld until the index is current and critical findings are resolved.";

export function renderHealthSummary(health: HealthSummary): string {
  const { verdict, indexed, overview, pendingProposals, critical, warning } = health;
  const lines = [
    `${verdict.toUpperCase()} | critical ${critical.length} | warnings ${warning.length} | pending proposals ${pendingProposals}`,
    `Index ${indexed ? "current" : "not current"} | Reviewed overview ${overview}`,
  ];
  for (const status of ["critical", "warning", "info"] as const) {
    if (health[status].length) lines.push(`${status.toUpperCase()}  ${health[status].join(", ")}`);
  }
  return [...lines, health.guidance].join("\n");
}

function limits({ omittedMatches, scanTruncated, staged }: Handoff["navigation"]): string {
  const messages = [];
  if (scanTruncated) messages.push("The scan reached its file limit.");
  if (staged?.omittedStaged)
    messages.push(`${staged.omittedStaged} other staged ${staged.omittedStaged === 1 ? "path" : "paths"} omitted.`);
  if (staged?.moreSuggestions) messages.push("Additional test suggestions omitted.");
  if (!staged && omittedMatches) messages.push(`${omittedMatches} more ${omittedMatches === 1 ? "match" : "matches"} omitted.`);
  return messages.join(" ");
}

type Navigation = Handoff["navigation"];

function basis(nav: Navigation) {
  if (nav.staged) {
    const { fileCount, testCount, history } = nav.staged;
    const count = `${fileCount} staged ${fileCount === 1 ? "file" : "files"} · ${testCount} staged ${testCount === 1 ? "test" : "tests"}`;
    const mode = history ? ` · ${history.commitsScanned} local ${history.commitsScanned === 1 ? "commit" : "commits"} checked` : "";
    const note =
      fileCount + testCount === 0
        ? "No visible staged additions or edits. Check git diff --cached and the current exclusions."
        : "Visible additions and edits only. Check the staged diff separately. No tests were run.";
    return `${count}${mode}. ${note}`;
  }
  if (!nav.focus) return scope;
  if (!nav.history) return "Matched by name. Add --history to look for paths that changed together. Check the code and tests.";
  const n = nav.history.commitsScanned;
  return `Checked ${n} local ${n === 1 ? "commit" : "commits"}. Shared changes can suggest a connection. Verify test coverage separately.`;
}

function comparisonNote(report: Handoff | Peek): string {
  const change = report.health && report.comparison;
  if (!change || change.status === "withheld") return hidden;
  if (change.status === "no-review") return "No human overview review has been recorded. Review a proposal before comparing changes.";
  if (change.status === "unrecorded")
    return "The prior review has no verified comparison point. A fresh human overview review can establish one.";
  if (change.status === "unavailable")
    return "The reviewed commit cannot be compared to HEAD. Check local history and ancestry before relying on this handoff.";
  const notes = ["Net changes between commits. Deleted and excluded paths are omitted."];
  if (change.policyChanged) notes.push("The extraction policy changed. Review the current rules.");
  if (change.reviewedDirty) notes.push("The reviewed tree had uncommitted edits. Their earlier contents cannot be reconstructed.");
  if (change.workingTreeChanged)
    notes.push(change.currentDirty ? "Current local edits are marked on each visible path." : "The working tree changed and is now clean.");
  if (!change.visibleCount) notes.push("No visible paths to list. Check the review status separately.");
  return notes.join(" ");
}

function changeLabel(report: Handoff | Peek, path: string) {
  const staged = report.navigation.staged;
  if (staged) {
    const test = staged.tests.find((item) => item.path === path);
    if (!test)
      return staged.tests.some((item) => item.related.some((match) => match.file === path)) ? "" : "No related test shown. Check manually.";
    const reasons = test.related.map(({ file, sharedChanges }) => {
      const match = sharedChanges ? `${sharedChanges} shared ${sharedChanges === 1 ? "commit" : "commits"}` : "name match";
      return `${JSON.stringify(file)} (${match})`;
    });
    return [test.staged ? "Staged" : "Not staged", ...reasons].join(" · ");
  }
  const comparison = report.health && report.comparison;
  const change = comparison?.status === "compared" ? comparison.changes.find((item) => item.path === path) : null;
  const count = report.navigation.history?.coChanges.find((entry) => entry.path === path)?.count;
  const labels = [];
  if (change?.committed) labels.push(change.committed === "added" ? "Added" : "Modified");
  if (change?.local) labels.push("Uncommitted now");
  if (count) labels.push(`Changed together in ${count} ${count === 1 ? "commit" : "commits"}`);
  return labels.join(" · ");
}

function groups(nav: Navigation) {
  if (nav.staged)
    return [
      { label: "Staged files", paths: nav.files },
      { label: "Tests to inspect", paths: nav.tests },
    ].filter((group) => group.paths.length);
  const files = { label: nav.focus === "file" ? "Starting file" : "Files to inspect", paths: nav.files };
  const tests = { label: nav.focus === "test" ? "Starting test" : "Possible tests", paths: nav.tests };
  return nav.focus === "test" ? [tests, files] : [files, tests];
}

export function renderHandoffText(report: Handoff | Peek): string {
  const { task, health, navigation } = report;
  const lines = [health ? renderHealthSummary(health) : `PREVIEW | ${previewNote}`];
  if (!navigation.available) return [...lines, comparisonNote(report)].join("\n");
  if (report.health && report.comparison?.status === "compared") {
    const { reviewedHead, visibleCount } = report.comparison;
    lines.push(
      `Reviewed ${reviewedHead.slice(0, 12)} → HEAD ${report.head?.slice(0, 12)} | Visible paths ${visibleCount}`,
      comparisonNote(report),
    );
  }
  const revision = report.health ? ` | HEAD ${report.head?.slice(0, 12) ?? "unborn"}` : "";
  if (navigation.staged) lines.push(basis(navigation));
  else if (!report.health || !report.comparison || task !== "Changes since review") {
    lines.push(`${navigation.focus ? "Path" : "Task"} ${JSON.stringify(task)}${revision}`, basis(navigation));
  }
  for (const { label, paths } of groups(navigation)) {
    const entries = paths.map((file) => {
      const changes = changeLabel(report, file);
      return JSON.stringify(file) + (changes ? ` (${changes})` : "");
    });
    if (navigation.staged) lines.push(label, ...entries.map((entry) => `  ${entry}`));
    else lines.push(`${label}  ${entries.join(", ") || "No matching paths"}`);
  }
  const note = limits(navigation);
  if (note) lines.push(note);
  if (!health) lines.push("No Atlas state created. Use init --dry-run to preview setup.");
  return lines.join("\n");
}

// Dynamic values are text only. No script, remote resources, file links, or persisted review decisions.
function escapeText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function pathList(title: string, paths: readonly string[], report: Handoff | Peek): string {
  const items = paths.map((file) => {
    const changes = changeLabel(report, file);
    const detail = changes ? `<small>${escapeText(changes)}</small>` : "";
    return `<label><input type="checkbox" autocomplete="off"><span><code dir="auto">${escapeText(file)}</code>${detail}</span></label>`;
  });
  return `<fieldset><legend>${title}</legend>${items.join("") || "<p>No matching paths. Try a term from the file name.</p>"}</fieldset>`;
}

function checklist(report: Handoff | Peek): string {
  const nav = report.navigation;
  if (!nav.available) return `<section><h2>Navigation paused</h2><p>${comparisonNote(report)}</p></section>`;
  const total = nav.files.length + nav.tests.length;
  const note = limits(nav);
  return `<form autocomplete="off">
    <div class="row"><h2>Inspection checklist</h2>${total ? '<button type="reset">Reset</button>' : ""}</div>
    ${report.health && report.comparison && !nav.history ? "" : `<p>${basis(nav)}</p>`}
    ${groups(nav)
      .map(({ label, paths }) => pathList(label, paths, report))
      .join("")}
    ${total ? '<p class="done" role="status">All listed paths checked. Review status is unchanged.</p>' : ""}
    ${note ? `<p>${note}</p>` : ""}
  </form>`;
}

function metrics(report: Handoff | Peek): string {
  const { health, navigation } = report;
  if (!health) {
    return `<div><dt>Files shown</dt><dd>${navigation.files.length}</dd></div>
      <div><dt>Possible tests</dt><dd>${navigation.tests.length}</dd></div>
      <div><dt>Review status</dt><dd>Unchecked</dd></div>`;
  }
  return `<div><dt>Index</dt><dd>${health.indexed ? "Current" : "Not current"}</dd></div>
      <div><dt>Reviewed overview</dt><dd>${health.overview}</dd></div>
      <div><dt>Pending proposals</dt><dd>${health.pendingProposals}</dd></div>`;
}

function healthDetails(health: HealthSummary | null): string {
  if (!health) {
    return `<aside><h2>Before setup</h2><p>${previewNote}</p>
      <p class="action">No Atlas state was created. Inspect the suggested paths and run the relevant tests.</p>
      <details><summary>What does setup add?</summary><p>Atlas can track changes across commits and flag outdated reviews. Use init --dry-run to see what setup would write.</p></details></aside>`;
  }
  const findings = (["critical", "warning", "info"] as const)
    .filter((status) => health[status].length)
    .map((status) => `<h3>${status}</h3>${health[status].map((id) => `<code>${escapeText(id)}</code>`).join("")}`)
    .join("");
  return `<aside><h2>Health findings</h2>${findings || "<p>All checks passed for this snapshot.</p>"}
    <p class="action">${escapeText(health.guidance)}</p>
    <details><summary>How to read this</summary><p>The index tracks the last sync. A new review requires human approval. Critical findings block file suggestions. Run health for details.</p></details></aside>`;
}

function comparisonPanel(report: Handoff | Peek): string {
  if (!report.health || report.comparison?.status !== "compared") return "";
  const { reviewedHead, visibleCount } = report.comparison;
  return `<section class="comparison" aria-label="Review comparison">
    <div class="range"><div><h3>Reviewed commit</h3><code>${escapeText(reviewedHead.slice(0, 12))}</code></div>
    <div class="track" aria-hidden="true"></div>
    <div><h3>Current HEAD</h3><code>${escapeText(report.head?.slice(0, 12) ?? "")}</code></div>
    <div><h3>Visible changes</h3><strong>${visibleCount} ${visibleCount === 1 ? "path" : "paths"}</strong></div></div>
    <p>${comparisonNote(report)}</p></section>`;
}

export function renderHandoffHtml(report: Handoff | Peek): string {
  const { task, health, generatedAt } = report;
  const css = readFileSync(new URL("./web/public/handoff.css", import.meta.url), "utf8");
  const kind = report.navigation.staged ? "Staged changes" : health ? "Task handoff" : "Path preview";
  const status = health?.verdict ?? "preview";
  const revision = report.health ? `HEAD ${escapeText(report.head?.slice(0, 12) ?? "unborn")}` : "Git index";
  const contours = Array.from(
    { length: 16 },
    (_, i) => `<ellipse cx="${243 - i * 2}" cy="120" rx="${26 + i * 13}" ry="${15 + i * 8}"/>`,
  ).join("");
  const title = health?.verdict === "blocked" ? "Handoff blocked" : task;
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Context Atlas — ${kind}</title><style>${css}</style></head>
<body class="${status}"><main>
  <header class="row"><strong><svg width="30" height="30" viewBox="0 0 30 30" aria-hidden="true">
    <path d="M2 19l13 7 13-7M2 13l13 7 13-7" stroke="currentColor" fill="none" stroke-width="2.5"/>
    <path d="M1 8l14-7 14 7-14 7z" fill="#087462"/></svg>Context Atlas</strong><span>${kind}</span></header>
  <article>
    <svg class="map" aria-hidden="true" viewBox="0 0 420 240"><g transform="rotate(-32 240 120)">${contours}</g>
      <circle cx="242" cy="120" r="6"/><path d="M242 83v22m0 30v22m-37-37h22m30 0h22"/></svg>
    <div class="hero">
      <b class="verdict">${status}</b>
      <h1 dir="auto">${escapeText(title)}</h1>
      <div class="stamp">${revision} <time>${escapeText(generatedAt.slice(0, 16).replace("T", " "))} UTC</time></div>
    </div>
    <dl>
      ${metrics(report)}
    </dl>
  </article>
  ${comparisonPanel(report)}
  <div class="layout">
    ${healthDetails(health)}
    ${checklist(report)}
  </div>
  <footer>Offline snapshot · Run ${health ? "handoff" : "peek"} again after changes. Checkboxes stay in this page and never approve a review.</footer>
</main></body></html>`;
}
