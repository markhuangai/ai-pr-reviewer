import type {
  ChangedFile,
  GoalSubmission,
  ReviewEvidenceReference,
  ReviewFinding,
  ReviewFindingEvidence,
  ReviewLimitation,
} from "../lib/types.js";
import { reviewFindingGaps, type ReviewValidationGap } from "./review-assessment.js";

export const MAX_FRESHNESS_REJECTIONS = 2;
export const FRESHNESS_REJECTION_MESSAGE =
  "Context was compacted after this finding's evidence was read. Re-read its changed location and cite the new evidenceRef.";
export const FRESHNESS_GUIDANCE =
  "Context was compacted. Inspection credit is retained. Before submitting, re-read the changed location of every finding you will report and cite the new evidenceRefs.";
export const STALE_EVIDENCE_LIMITATION =
  "Context was compacted after the evidence for these findings was read; the cited code was not re-read before submission.";

export type FreshnessCheck = (
  finding: ReviewFinding & ReviewFindingEvidence,
) => ReviewValidationGap | undefined;

function evidenceSequence(id: string): number | undefined {
  const match = /^ev-([1-9][0-9]*)$/u.exec(id);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

export class ReviewFreshness {
  watermark = 0;
  compactions = 0;
  private guidancePending = false;

  markCompaction(references: ReadonlyMap<string, ReviewEvidenceReference>): void {
    this.compactions += 1;
    for (const id of references.keys())
      this.watermark = Math.max(this.watermark, evidenceSequence(id) ?? 0);
    this.guidancePending = true;
  }

  takeGuidance(): string | undefined {
    if (!this.guidancePending) return undefined;
    this.guidancePending = false;
    return FRESHNESS_GUIDANCE;
  }

  findingGap(
    finding: ReviewFinding & ReviewFindingEvidence,
    files: readonly ChangedFile[],
    references: ReadonlyMap<string, ReviewEvidenceReference>,
  ): ReviewValidationGap | undefined {
    if (this.watermark === 0) return undefined;
    const fresh = {
      ...finding,
      evidenceRefs: finding.evidenceRefs.filter(
        (id) => (evidenceSequence(id) ?? 0) > this.watermark,
      ),
    };
    if (reviewFindingGaps(fresh, files, references).length === 0) return undefined;
    const paths = finding.path === undefined ? [] : [finding.path];
    return {
      category: "freshness",
      message: FRESHNESS_REJECTION_MESSAGE,
      paths,
      nextCall: { tool: "read_pr_diff", arguments: { paths } },
    };
  }

  check(
    files: readonly ChangedFile[],
    references: ReadonlyMap<string, ReviewEvidenceReference>,
    rejections: number,
  ): FreshnessCheck | undefined {
    if (rejections >= MAX_FRESHNESS_REJECTIONS) return undefined;
    return (finding) => this.findingGap(finding, files, references);
  }

  finalize(
    submission: GoalSubmission,
    evidence: readonly ReviewFindingEvidence[],
    files: readonly ChangedFile[],
    references: ReadonlyMap<string, ReviewEvidenceReference>,
  ): { readonly submission: GoalSubmission; readonly limitation?: ReviewLimitation } {
    const stale = submission.findings.filter((finding, index) => {
      const support = evidence[index];
      return (
        support !== undefined &&
        this.findingGap(
          {
            ...finding,
            evidenceRefs: support.evidenceRefs,
            countercheck: support.countercheck,
            counterevidenceRefs: support.counterevidenceRefs,
          },
          files,
          references,
        ) !== undefined
      );
    });
    if (stale.length === 0) return { submission };
    const limitation = {
      paths: [...new Set(stale.flatMap((finding) => finding.path ?? []))],
      reason: STALE_EVIDENCE_LIMITATION,
    };
    return {
      submission: { ...submission, limitations: [...submission.limitations, limitation] },
      limitation,
    };
  }
}
