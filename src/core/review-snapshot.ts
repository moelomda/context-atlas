import { getCanonicalProjectEntity } from "./claim-status.js";
import { getCurrentGuidanceWatermark } from "./config.js";
import type { AtlasDatabase } from "./database.js";
import { validateEvidenceLocators } from "./evidence-validation.js";
import { getRepoStatus } from "./git.js";
import type { ProposalRecord } from "./types.js";

export const REVIEW_CHANGED =
  "This overview was prepared for a different or unrecorded repository snapshot. Synchronize and review a fresh proposal.";

// Commit evidence remains reachable when HEAD advances. An overview must also
// match the observed project snapshot and its extraction policy.
export function currentReviewSnapshot(root: string, database: AtlasDatabase) {
  const id = getCanonicalProjectEntity(database)?.primaryEvidenceId;
  const evidence = id ? database.getEvidence(id) : null;
  if (evidence?.kind !== "repository_snapshot" || evidence.locator !== "repository:current") return null;
  const { head, workingTreeFingerprint, dirty } = getRepoStatus(root);
  const guidanceWatermark = getCurrentGuidanceWatermark(root).watermark;
  if (
    database.getMeta("last_synced_head") !== (head ?? "UNBORN") ||
    database.getMeta("last_synced_worktree_fingerprint") !== workingTreeFingerprint ||
    database.getMeta("last_synced_guidance_watermark") !== guidanceWatermark ||
    validateEvidenceLocators(root, [evidence]).results[0]?.outcome !== "verified"
  )
    return null;
  return { evidenceId: evidence.id, head, workingTreeFingerprint, dirty, guidanceWatermark };
}

export function matchesReviewSnapshot(proposal: ProposalRecord, snapshot: ReturnType<typeof currentReviewSnapshot>) {
  return (
    snapshot !== null &&
    proposal.payload.observedRepositoryEvidenceId === snapshot.evidenceId &&
    proposal.payload.observedGuidanceWatermark === snapshot.guidanceWatermark
  );
}
