import type { GoalResult, GoalSubmission, ReviewConfig, ReviewModelUsage } from "../lib/types.js";
import { withTokenUsage } from "./agent-logging.js";
import { acceptedSubmissionResult } from "./review-submission.js";

export const REVIEW_DEADLINE_MAX_LEAD_MS = 5 * 60 * 1_000;
export const REVIEW_DEADLINE_ERROR = "Review deadline reached.";
export const REVIEW_DEADLINE_CUE =
  "The review deadline is near. Call submit_review now with the findings you can support. Paths you have not read will be reported as unread.";

export interface ReviewDeadline {
  readonly minutes: number;
  readonly at: number;
  readonly leadMs: number;
  readonly cueAt: number;
}

export function reviewDeadlineLeadMs(minutes: number): number {
  return Math.min(REVIEW_DEADLINE_MAX_LEAD_MS, (minutes * 60 * 1_000) / 2);
}

export function reviewDeadlineFrom(startedAt: number, minutes: number): ReviewDeadline {
  const at = startedAt + minutes * 60 * 1_000;
  const leadMs = reviewDeadlineLeadMs(minutes);
  return { minutes, at, leadMs, cueAt: at - leadMs };
}

export function configuredReviewDeadline(
  config: Pick<ReviewConfig, "reviewDeadlineAt" | "reviewDeadlineMinutes">,
): ReviewDeadline | undefined {
  if (config.reviewDeadlineAt === undefined) return undefined;
  if (config.reviewDeadlineMinutes === undefined)
    throw new Error("A review deadline time requires its configured minutes.");
  const leadMs = reviewDeadlineLeadMs(config.reviewDeadlineMinutes);
  return {
    minutes: config.reviewDeadlineMinutes,
    at: config.reviewDeadlineAt,
    leadMs,
    cueAt: config.reviewDeadlineAt - leadMs,
  };
}

export function reviewDeadlineStop(
  deadline: ReviewDeadline | undefined,
  controller: AbortController | undefined,
  now = Date.now(),
): { readonly deadline?: { controller: AbortController; milliseconds: number; reason: Error } } {
  if (deadline === undefined || controller === undefined) return {};
  return {
    deadline: {
      controller,
      milliseconds: Math.max(0, deadline.at - now),
      reason: new Error(REVIEW_DEADLINE_ERROR),
    },
  };
}

export function reviewDeadlineSummary(deadline: ReviewDeadline): string {
  return `Review deadline: ${deadline.minutes} min; goal sessions stop at ${new Date(deadline.at).toISOString()}; wrap-up cue from ${new Date(deadline.cueAt).toISOString()}.`;
}

export function reviewDeadlinePassed(
  config: Pick<ReviewConfig, "reviewDeadlineAt">,
  now = Date.now(),
): boolean {
  return config.reviewDeadlineAt !== undefined && now >= config.reviewDeadlineAt;
}

export function reviewDeadlineCueDue(
  deadline: ReviewDeadline | undefined,
  alreadySent: boolean,
  now = Date.now(),
): deadline is ReviewDeadline {
  return deadline !== undefined && !alreadySent && now >= deadline.cueAt;
}

export function notStartedDeadlineResult(goal: string): GoalResult {
  return {
    prompt: goal,
    status: "failed",
    error: REVIEW_DEADLINE_ERROR,
    diagnostics: {
      submissionAttempts: 0,
      repairAttempts: 0,
      evidenceReferences: 0,
      rejectionCounts: {},
      termination: "deadline",
    },
    tokenUsage: { models: [], complete: true },
  };
}

export function reviewDeadlineResult(
  goal: string,
  accepted: GoalSubmission | undefined,
  retained: GoalSubmission | undefined,
  models: readonly ReviewModelUsage[],
  mcpServersConfigured = false,
): GoalResult {
  if (accepted !== undefined)
    return acceptedSubmissionResult(
      goal,
      accepted,
      mcpServersConfigured
        ? { checked: false, failures: "", error: "not verified before the review deadline" }
        : { checked: false, failures: "" },
      models,
      false,
    );
  return withTokenUsage(
    {
      prompt: goal,
      status: retained === undefined ? "failed" : "incomplete",
      ...(retained === undefined ? {} : { submission: retained }),
      error: REVIEW_DEADLINE_ERROR,
    },
    models,
    false,
  );
}
