import { loadConfig } from "./config.js";
import { withStableContractRead } from "./contracts.js";
import { navigationFiles } from "./evidence-validation.js";
import { getHealthReport } from "./health.js";
import { compareReview, type ReviewComparison } from "./review-changes.js";
import { readIndex, selectStagedPaths, type Selection } from "./staged.js";
import { findSecrets } from "./security.js";
import { readCoChanges } from "./navigation-git.js";
import { selectHandoffPaths } from "./navigation.js";
import type { HealthReport } from "./types.js";

export { selectHandoffPaths };

export function summarizeHealth(report: HealthReport) {
  const passed = (id: string) => report.checks.some((item) => item.id === id && item.status === "pass");
  const indexed = passed("repository-sync");
  const reviewed = passed("approved-overview");
  const ids = (status: "critical" | "warning" | "info") => report.checks.filter((item) => item.status === status).map((item) => item.id);

  let guidance: string;
  if (!report.safeToUse) guidance = "Stop. Inspect critical findings before relying on context or changing the store.";
  else if (!passed("ledger-outbox")) guidance = "Inspect the pending audit entries before another handoff.";
  else if (!indexed) guidance = "Review repository changes before a human runs sync. Sync does not renew approval.";
  else if (!reviewed) guidance = "Check the evidence with a human reviewer. Sync alone cannot approve an overview.";
  else if (report.warningCount > 0) guidance = "Inspect the warnings before relying on affected context.";
  else guidance = "Check the code and tests before relying on this handoff.";

  return {
    verdict: report.verdict,
    indexed,
    overview: !reviewed ? "not current" : report.safeToUse ? "current" : "withheld",
    pendingProposals: report.pendingProposals,
    critical: ids("critical"),
    warning: ids("warning"),
    info: ids("info"),
    guidance,
  } as const;
}

export type HealthSummary = ReturnType<typeof summarizeHealth>;

export function validateHandoffTask(input: string): string {
  const task = input.trim();
  if (!task || task.length > 240 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(task)) {
    throw new Error("Provide a single-line task of 1 to 240 characters without control characters.");
  }
  if (findSecrets(task).length) throw new Error("The handoff task appears to contain sensitive data. Remove it and retry.");

  return task;
}

export function buildHandoff(root: string, input: string, options: { history?: boolean; sinceReview?: boolean; staged?: boolean } = {}) {
  if (options.staged && (input || options.sinceReview)) throw new Error("--staged takes no task or review comparison.");
  const task = options.staged ? "Tests for staged changes" : options.sinceReview && !input ? "" : validateHandoffTask(input);
  return withStableContractRead(root, ({ database, repository }) => {
    const report = getHealthReport(root, database, repository);
    const health = summarizeHealth(report);
    const ready = report.safeToUse && health.indexed;
    const visible = ready ? navigationFiles(root) : [];
    const comparison: ReviewComparison | null = !options.sinceReview
      ? null
      : ready
        ? compareReview({ database, repository }, visible)
        : { status: "withheld" };
    const available = ready && (!comparison || comparison.status === "compared");
    const paths = comparison?.status === "compared" ? comparison.changes.map((item) => item.path) : visible;
    const index = available && options.staged ? readIndex(root) : null;
    const selection: Selection = index
      ? selectStagedPaths(root, index, visible, Boolean(options.history), repository.head ?? "HEAD", loadConfig(root).config.maxCommits)
      : selectHandoffPaths(
          task,
          available ? paths : [],
          available && options.history
            ? (file, inventory) => readCoChanges(root, file, inventory, repository.head ?? "HEAD", loadConfig(root).config.maxCommits)
            : undefined,
        );
    if (comparison?.status === "compared") {
      const shown = new Set([...selection.files, ...selection.tests]);
      comparison.changes = comparison.changes.filter((change) => shown.has(change.path));
    }
    return {
      schemaVersion: 1,
      scope: "navigation-only",
      generatedAt: report.generatedAt,
      head: repository.head,
      health,
      task: task || "Changes since review",
      comparison,
      navigation: {
        available,
        ...selection,
        scanTruncated: health.warning.includes("scan-completeness") || Boolean(index?.truncated),
      },
    } as const;
  });
}

export type Handoff = ReturnType<typeof buildHandoff>;
