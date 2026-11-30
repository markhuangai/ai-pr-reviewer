import type { HookCallback, Options } from "@anthropic-ai/claude-agent-sdk";

import { readPullRequestFilesFromSnapshots } from "../src/lib/git-changed-files.js";
import { incompleteGoalDetails } from "../src/lib/review-status.js";
import type { GoalResult, ReviewConfig } from "../src/lib/types.js";
import { runReviewGoal } from "../src/runtime/agent.js";
import { createDeferred, createReviewGoalsRunner } from "../src/runtime/agent-session.js";
import {
  REVIEW_DEADLINE_CUE,
  REVIEW_DEADLINE_ERROR,
  reviewDeadlineFrom,
  reviewDeadlineLeadMs,
} from "../src/runtime/review-deadline.js";
import { runSharedDiscovery } from "../src/runtime/shared-discovery.js";
import { assert, CancellationError, emptyConversation, test } from "./agent-test-helpers.js";
import type { TestContext } from "./agent-test-helpers.js";
import {
  completeReviewScript,
  historyText,
  isolatedTemporaryRoot,
  modelFixture,
  nativeReview,
} from "./codex-test-helpers.js";
import { makeReplayRepository } from "./git-test-helpers.js";
import {
  protocolBriefing,
  protocolDocument,
  protocolResult,
  recoveryConfig,
  recoveryRepository,
  recoveryState,
  recoverySubmission,
  reviewProtocolQuery,
  type ReviewProtocol,
} from "./review-protocol-test-helpers.js";

function captureOutput(t: TestContext): string[] {
  const lines: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => {
    if (typeof chunk !== "string") return write(chunk);
    lines.push(...chunk.split("\n"));
    return true;
  });
  return lines;
}

function goalEvents(lines: readonly string[], kind: string): Record<string, unknown>[] {
  const marker = `[ai-pr-reviewer][goal 1] ${kind} details: `;
  return lines.flatMap((line) => {
    const start = line.indexOf(marker);
    return start < 0
      ? []
      : [JSON.parse(line.slice(start + marker.length)) as Record<string, unknown>];
  });
}

function deadlineConfig(
  deadlineInMs: number,
  minutes: number,
  overrides: Partial<ReviewConfig> = {},
): ReviewConfig {
  return recoveryConfig({
    reviewDeadlineMinutes: minutes,
    reviewDeadlineAt: Date.now() + deadlineInMs,
    ...overrides,
  });
}

function observeBatchContexts(options: Options): string[] {
  const contexts: string[] = [];
  for (const matcher of options.hooks?.PostToolBatch ?? [])
    matcher.hooks = matcher.hooks.map((hook): HookCallback => async (...args) => {
      const output = await hook(...args);
      const specific = "hookSpecificOutput" in output ? output.hookSpecificOutput : undefined;
      if (
        specific?.hookEventName === "PostToolBatch" &&
        typeof specific.additionalContext === "string"
      )
        contexts.push(specific.additionalContext);
      return output;
    });
  return contexts;
}

function deadlineFields(contexts: readonly string[]): unknown[] {
  return contexts.flatMap((context) => {
    const document = JSON.parse(context.slice(context.lastIndexOf("\n") + 1)) as {
      deadline?: unknown;
    };
    return document.deadline === undefined ? [] : [document.deadline];
  });
}

async function* completeAndSubmit(protocol: ReviewProtocol) {
  yield* protocolBriefing(protocol);
  yield* protocol.call("read_pr_diff", { remaining: true });
  const accepted = yield* protocol.call("submit_review", {
    summary: "Inspected",
    findings: [],
    limitations: [],
  });
  assert.equal(accepted.content[0]?.text, "Review submission accepted.");
}

async function deadlineRepository(t: TestContext) {
  const repository = await recoveryRepository(t);
  const files = await readPullRequestFilesFromSnapshots(
    repository.context,
    repository.root,
    repository.baseSha,
  );
  return { repository, files };
}

test("deadline lead time is five minutes or half the deadline, whichever is shorter", () => {
  assert.equal(reviewDeadlineLeadMs(5), 150_000);
  assert.equal(reviewDeadlineLeadMs(10), 300_000);
  assert.equal(reviewDeadlineLeadMs(360), 300_000);
  assert.deepEqual(reviewDeadlineFrom(1_000, 40), {
    minutes: 40,
    at: 2_401_000,
    leadMs: 300_000,
    cueAt: 2_101_000,
  });
});

test("a goal accepted before the deadline completes unaffected", async (t) => {
  const lines = captureOutput(t);
  const { repository, files } = await deadlineRepository(t);
  const run = (config: ReviewConfig) =>
    runReviewGoal(
      "check",
      0,
      repository.context,
      files,
      emptyConversation,
      config,
      repository.diff,
      repository.root,
      reviewProtocolQuery(async function* (protocol) {
        yield* completeAndSubmit(protocol);
        yield protocolResult();
      }),
    );
  const unbounded = await run(recoveryConfig());
  const bounded = await run(deadlineConfig(60 * 60_000, 60));

  assert.equal(bounded.status, "completed");
  assert.equal(bounded.error, undefined);
  assert.equal(bounded.diagnostics?.termination, unbounded.diagnostics?.termination);
  assert.notEqual(bounded.diagnostics?.termination, "deadline");
  assert.deepEqual(bounded.submission, unbounded.submission);
  assert.equal(bounded.tokenUsage?.complete, unbounded.tokenUsage?.complete);
  assert.deepEqual(goalEvents(lines, "session deadline-wrap-up"), []);
  assert.deepEqual(goalEvents(lines, "session deadline-reached"), []);
});

test("a goal still reading at the deadline fails with termination deadline and closes", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 0 });
  const lines = captureOutput(t);
  const { repository, files } = await deadlineRepository(t);
  const ready = createDeferred<undefined>();
  let closed = false;
  const running = runReviewGoal(
    "check",
    0,
    repository.context,
    files,
    emptyConversation,
    deadlineConfig(60_000, 5),
    repository.diff,
    repository.root,
    reviewProtocolQuery(async function* (protocol) {
      yield* protocolBriefing(protocol);
      ready.resolve(undefined);
      await protocol.closed;
      closed = true;
    }),
  );
  await ready.promise;
  t.mock.timers.tick(60_000);
  const result = await running;

  assert.equal(result.status, "failed");
  assert.equal(result.error, REVIEW_DEADLINE_ERROR);
  assert.equal(result.submission, undefined);
  assert.equal(result.diagnostics?.termination, "deadline");
  assert.equal(result.tokenUsage?.complete, false);
  assert.equal(closed, true);
  const [reached, ...extra] = goalEvents(lines, "session deadline-reached");
  assert.deepEqual(extra, []);
  assert.equal(reached?.phase_before, "waiting-for-turn-result");
  assert.equal(reached.submission_accepted, false);
  assert.equal(reached.retained_findings, 0);
  assert.equal(reached.status, "failed");
  assert.equal(typeof reached.elapsed_session_ms, "number");
  const [summary] = goalEvents(lines, "diagnostic review-result");
  assert.equal(summary?.termination, "deadline");
  assert.equal(summary.status, "failed");
  assert.deepEqual(summary.missingPaths, ["review.txt", "unread.txt"]);
});

test("a candidate rejected only for unread paths is kept as incomplete at the deadline", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 0 });
  const lines = captureOutput(t);
  const { repository, files } = await deadlineRepository(t);
  const ready = createDeferred<undefined>();
  const running = runReviewGoal(
    "check",
    0,
    repository.context,
    files,
    emptyConversation,
    deadlineConfig(60_000, 5),
    repository.diff,
    repository.root,
    reviewProtocolQuery(async function* (protocol) {
      yield* protocolBriefing(protocol);
      yield* protocol.call("read_pr_diff", { paths: ["review.txt"] });
      const state = yield* recoveryState(protocol);
      const evidence = state.evidence.find((reference) => reference.kind === "repository_diff");
      assert.ok(evidence);
      const rejected = yield* protocol.call("submit_review", recoverySubmission(evidence.id));
      assert.deepEqual(protocolDocument(rejected).categories, ["inspection"]);
      ready.resolve(undefined);
      await protocol.closed;
    }),
  );
  await ready.promise;
  t.mock.timers.tick(60_000);
  const result = await running;

  assert.equal(result.status, "incomplete");
  assert.equal(result.error, REVIEW_DEADLINE_ERROR);
  assert.equal(result.diagnostics?.termination, "deadline");
  assert.equal(result.submission?.findings[0]?.title, "Unchecked result");
  assert.deepEqual(result.submission.limitations.at(-1), {
    paths: [],
    reason: "Required inspection stopped: deadline.",
  });
  assert.deepEqual(result.inspection?.missingPaths, ["unread.txt"]);
  const [reached] = goalEvents(lines, "session deadline-reached");
  assert.equal(reached?.status, "incomplete");
  assert.equal(reached.retained_findings, 1);
  assert.equal(reached.submission_accepted, false);
});

for (const mcp of [false, true])
  test(`a deadline during the post-acceptance grace ${mcp ? "fails closed when MCP status is unverified" : "keeps the goal completed"}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 0 });
    const lines = captureOutput(t);
    const { repository, files } = await deadlineRepository(t);
    const ready = createDeferred<undefined>();
    const running = runReviewGoal(
      "check",
      0,
      repository.context,
      files,
      emptyConversation,
      deadlineConfig(
        10_000,
        5,
        mcp ? { mcpServers: { knowledge: { type: "http", url: "https://mcp.example.test" } } } : {},
      ),
      repository.diff,
      repository.root,
      reviewProtocolQuery(async function* (protocol) {
        yield* completeAndSubmit(protocol);
        ready.resolve(undefined);
        await protocol.closed;
      }),
    );
    await ready.promise;
    t.mock.timers.tick(10_000);
    const result = await running;

    assert.equal(result.status, mcp ? "failed" : "completed");
    assert.equal(
      result.error,
      mcp
        ? "Configured MCP server status check failed: not verified before the review deadline"
        : undefined,
    );
    assert.equal(result.submission?.summary, "Inspected");
    assert.equal(result.diagnostics?.termination, "deadline");
    assert.equal(result.tokenUsage?.complete, false);
    const [reached] = goalEvents(lines, "session deadline-reached");
    assert.equal(reached?.status, mcp ? "failed" : "completed");
    assert.equal(reached.submission_accepted, true);
  });

for (const configured of [true, false])
  test(`the wrap-up cue ${configured ? "arrives once after the lead time" : "never arrives without a deadline"}`, async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 0 });
    const lines = captureOutput(t);
    const { repository, files } = await deadlineRepository(t);
    const beforeLead: unknown[] = [];
    const afterLead: unknown[] = [];
    const result = await runReviewGoal(
      "check",
      0,
      repository.context,
      files,
      emptyConversation,
      configured ? deadlineConfig(9 * 60_000, 30) : recoveryConfig(),
      repository.diff,
      repository.root,
      reviewProtocolQuery(async function* (protocol) {
        const contexts = observeBatchContexts(protocol.options);
        yield* protocol.call("read_review_briefing", {});
        beforeLead.push(...deadlineFields(contexts));
        assert.deepEqual(goalEvents(lines, "session deadline-wrap-up"), []);
        t.mock.timers.tick(4 * 60_000);
        yield* completeAndSubmit(protocol);
        afterLead.push(...deadlineFields(contexts));
        yield protocolResult();
      }),
    );

    assert.equal(result.status, "completed");
    assert.deepEqual(beforeLead, []);
    if (!configured) {
      assert.deepEqual(afterLead, []);
      assert.deepEqual(goalEvents(lines, "session deadline-wrap-up"), []);
      return;
    }
    assert.deepEqual(afterLead, [REVIEW_DEADLINE_CUE]);
    const [cue, ...extra] = goalEvents(lines, "session deadline-wrap-up");
    assert.deepEqual(extra, []);
    assert.deepEqual(cue, {
      deadline_at: new Date(9 * 60_000).toISOString(),
      remaining_ms: 5 * 60_000,
      lead_ms: 5 * 60_000,
      coverage_complete: false,
      briefing_complete: true,
      missing_paths: ["review.txt", "unread.txt"],
      submission_attempts: 0,
    });
  });

test("a goal queued past the deadline is not started", async (t) => {
  const lines = captureOutput(t);
  const repository = await makeReplayRepository(t);
  const files = await readPullRequestFilesFromSnapshots(
    repository.context,
    repository.root,
    repository.baseSha,
  );
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const started: number[] = [];
  const runner = createReviewGoalsRunner(
    (goal, index): Promise<GoalResult> => {
      started.push(index);
      t.mock.timers.tick(30_000);
      return Promise.resolve({
        prompt: goal,
        status: "completed",
        submission: { summary: "Done", findings: [], limitations: [] },
      });
    },
    reviewProtocolQuery(async function* (protocol) {
      await protocol.closed;
      yield protocolResult();
    }),
    runSharedDiscovery,
  );
  const run = await runner(
    repository.context,
    files,
    emptyConversation,
    deadlineConfig(30_000, 5, {
      parallelCount: 1,
      reviewPrompts: [
        { prompt: "first", files: [] },
        { prompt: "second", files: [] },
      ],
    }),
    [[], []],
    repository.root,
  );

  assert.deepEqual(started, [0]);
  assert.equal(run.goals[0]?.status, "completed");
  assert.deepEqual(run.goals[1], {
    prompt: "second",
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
  });
  assert.ok(lines.includes("Review goal 2 not started: review deadline reached."));
});

test("parent cancellation during a deadline run throws instead of returning a result", async (t) => {
  const lines = captureOutput(t);
  const { repository, files } = await deadlineRepository(t);
  const ready = createDeferred<undefined>();
  const controller = new AbortController();
  const running = runReviewGoal(
    "check",
    0,
    repository.context,
    files,
    emptyConversation,
    deadlineConfig(60 * 60_000, 60),
    repository.diff,
    repository.root,
    reviewProtocolQuery(async function* (protocol) {
      yield* protocolBriefing(protocol);
      ready.resolve(undefined);
      await protocol.closed;
    }),
    [],
    controller,
  );
  await ready.promise;
  const reason = new CancellationError("SIGTERM");
  controller.abort(reason);

  await assert.rejects(running, (error) => error === reason);
  assert.deepEqual(goalEvents(lines, "session deadline-reached"), []);
});

test("the deadline termination renders its public reason", () => {
  const details = incompleteGoalDetails([
    {
      prompt: "check",
      status: "failed",
      error: REVIEW_DEADLINE_ERROR,
      diagnostics: {
        submissionAttempts: 0,
        repairAttempts: 0,
        evidenceReferences: 0,
        rejectionCounts: {},
        termination: "deadline",
      },
    },
  ]);
  assert.match(details, /\| 1 \| Failed \| Configured review deadline reached; Goal failed/u);
});

test("Codex receives the deadline cue as a tool advisory", async (t) => {
  await isolatedTemporaryRoot(t);
  const fixture = await modelFixture(t, completeReviewScript());
  const result = await nativeReview(t, fixture.url, {
    maxTurns: 25,
    reviewDeadlineMinutes: 30,
    reviewDeadlineAt: Date.now() + 4 * 60_000,
  });

  assert.equal(result.status, "completed", result.error ?? "Native Codex review failed.");
  const history = historyText(fixture.requests.at(-1)?.body ?? {});
  assert.equal(history.split(REVIEW_DEADLINE_CUE).length - 1, 1);
});
