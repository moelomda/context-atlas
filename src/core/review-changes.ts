import { getCanonicalProjectEntity, isCanonicalProjectOverviewAssertion } from "./claim-status.js";
import type { StableContractReadContext } from "./contracts.js";
import { localFile, navigationGit } from "./navigation-git.js";
import type { currentReviewSnapshot } from "./review-snapshot.js";
import { getAssertionFromDatabase, queryAssertionsInDatabase } from "./temporal.js";

type Snapshot = NonNullable<ReturnType<typeof currentReviewSnapshot>>;
type Change = { path: string; committed: "added" | "modified" | null; local: boolean };

export type ReviewComparison =
  | { status: "withheld" }
  | { status: "no-review" }
  | { status: "unrecorded" }
  | { status: "unavailable" }
  | {
      status: "compared";
      reviewedHead: string;
      reviewedAt: string;
      reviewedDirty: boolean;
      currentDirty: boolean;
      workingTreeChanged: boolean;
      policyChanged: boolean;
      visibleCount: number;
      changes: Change[];
    };

function isSnapshot(value: unknown): value is Snapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<Snapshot>;
  const digest = (v: unknown) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
  return (
    typeof snapshot.evidenceId === "string" &&
    typeof snapshot.dirty === "boolean" &&
    digest(snapshot.workingTreeFingerprint) &&
    digest(snapshot.guidanceWatermark) &&
    (snapshot.head === null || (typeof snapshot.head === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(snapshot.head)))
  );
}

// Sync creates derived stale revisions. Only an attributed approval can move the comparison point.
export function compareReview({ database, repository }: StableContractReadContext, visible: string[]): ReviewComparison {
  const overview = database.getEntity("narrative:project-overview");
  if (!overview) return { status: "no-review" };
  const id = overview.payload.reviewedAssertionId;
  const project = getCanonicalProjectEntity(database);
  const review = typeof id === "string" ? getAssertionFromDatabase(database, id) : null;
  if (
    !project ||
    !review ||
    review.authority !== "human" ||
    review.lifecycle !== "accepted" ||
    review.reviewState !== "accepted" ||
    !isCanonicalProjectOverviewAssertion(review, project.id) ||
    review.metadata.projectionEntityId !== overview.id ||
    review.metadata.proposalId !== overview.payload.proposalId
  )
    return { status: "unrecorded" };
  const snapshot = review.metadata.reviewedSnapshot;
  if (
    !isSnapshot(snapshot) ||
    snapshot.evidenceId !== overview.payload.observedRepositoryEvidenceId ||
    snapshot.guidanceWatermark !== review.metadata.reviewedGuidanceWatermark
  )
    return { status: "unrecorded" };
  const latest = queryAssertionsInDatabase(database, { subjectId: project.id, predicate: "project.overview" }).filter((assertion) =>
    isCanonicalProjectOverviewAssertion(assertion, project.id),
  );
  const active = latest[0];
  if (
    latest.length !== 1 ||
    !active ||
    active.logicalId !== review.logicalId ||
    active.id !== overview.payload.assertionId ||
    (active.id !== review.id && (active.lifecycle !== "stale" || active.producer !== "context-atlas:staleness-v1"))
  )
    return { status: "unrecorded" };

  const root = repository.root;
  const from = snapshot.head;
  const to = repository.head;
  if (!from || !to || from.length !== to.length) return { status: "unavailable" };
  const policyChanged = snapshot.guidanceWatermark !== database.getMeta("last_synced_guidance_watermark");
  const workingTreeChanged = repository.workingTreeFingerprint !== snapshot.workingTreeFingerprint;
  const allowed = new Set(visible);
  const changes = new Map<string, Change>();
  function include(path: string, committed: Change["committed"], local: boolean) {
    if (!allowed.has(path) || path.includes("\uFFFD") || !localFile(root, path)) return;
    changes.set(path, { path, committed: committed ?? changes.get(path)?.committed ?? null, local });
  }
  try {
    if (from !== to) {
      navigationGit(root, ["merge-base", "--is-ancestor", from, to]);
      const raw = navigationGit(root, [
        "diff-tree",
        "--no-commit-id",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--diff-filter=AMT",
        "--name-status",
        "-r",
        "-z",
        from,
        to,
        "--",
      ]);
      const fields = raw.split("\0");
      if (fields.pop() !== "" || fields.length % 2 !== 0) throw new Error();
      for (let i = 0; i < fields.length; i += 2) {
        const status = fields[i];
        const path = fields[i + 1];
        if (!path || !status || !["A", "M", "T"].includes(status)) throw new Error();
        include(path, status === "A" ? "added" : "modified", false);
      }
    }
    if (repository.dirty && workingTreeChanged) {
      const current = navigationGit(root, ["status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "-z"]);
      for (const entry of current.split("\0")) if (entry) include(entry.slice(3), null, true);
    }
  } catch {
    // A missing object, divergent history or a bounded Git read failure must never look like an empty diff.
    return { status: "unavailable" };
  }
  return {
    status: "compared",
    reviewedHead: from,
    reviewedAt: review.recordedAt,
    reviewedDirty: snapshot.dirty,
    currentDirty: repository.dirty,
    workingTreeChanged,
    policyChanged,
    visibleCount: changes.size,
    changes: [...changes.values()],
  };
}
