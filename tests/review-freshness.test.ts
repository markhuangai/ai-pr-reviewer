import type { HookCallback, Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";

import { readPullRequestFilesFromSnapshots } from "../src/lib/git-changed-files.js";
import { runReviewGoal } from "../src/runtime/agent.js";
import { createDeferred } from "../src/runtime/agent-session.js";
import {
  FRESHNESS_GUIDANCE,
  FRESHNESS_REJECTION_MESSAGE,
  MAX_FRESHNESS_REJECTIONS,
  STALE_EVIDENCE_LIMITATION,
} from "../src/runtime/review-freshness.js";
import { assert, emptyConversation, test } from "./agent-test-helpers.js";
import type { TestContext } from "./agent-test-helpers.js";
import {
  completeReviewScript,
  historyText,
  isolatedTemporaryRoot,
  modelFixture,
  nativeReview,
} from "./codex-test-helpers.js";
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

const compaction = {
  type: "system",
  subtype: "compact_boundary",
  compact_metadata: { trigger: "auto", pre_tokens: 180_000 },
} as unknown as SDKMessage;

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

function observeBatchFields(options: Options, field: string): unknown[] {
  const values: unknown[] = [];
  for (const matcher of options.hooks?.PostToolBatch ?? [])
    matcher.hooks = matcher.hooks.map((hook): HookCallback => async (...args) => {
      const output = await hook(...args);
      const specific = "hookSpecificOutput" in output ? output.hookSpecificOutput : undefined;
      if (
        specific?.hookEventName === "PostToolBatch" &&
        typeof specific.additionalContext === "string"
      ) {
        const context = specific.additionalContext;
        const document = JSON.parse(context.slice(context.lastIndexOf("\n") + 1)) as Record<
          string,
          unknown
        >;
        if (document[field] !== undefined) values.push(document[field]);
      }
      return output;
    });
  return values;
}

async function* diffEvidence(protocol: ReviewProtocol, input: Record<string, unknown>) {
  const before = new Set(
    (yield* recoveryState(protocol)).evidence.map((reference) => reference.id),
  );
  yield* protocol.call("read_pr_diff", input);
  const evidence = (yield* recoveryState(protocol)).evidence.find(
    (reference) =>
      !before.has(reference.id) &&
      reference.kind === "repository_diff" &&
      reference.status === "complete" &&
      reference.paths?.includes("review.txt"),
  );
  assert.ok(evidence);
  return evidence.id;
}

async function freshnessRun(
  t: TestContext,
  exercise: (protocol: ReviewProtocol) => AsyncGenerator<SDKMessage>,
) {
  const repository = await recoveryRepository(t);
  const files = await readPullRequestFilesFromSnapshots(
    repository.context,
    repository.root,
    repository.baseSha,
  );
  return runReviewGoal(
    "check",
    0,
    repository.context,
    files,
    emptyConversation,
    recoveryConfig(),
    repository.diff,
    repository.root,
    reviewProtocolQuery(exercise),
  );
}

test("without a compaction, evidence read before submission is accepted", async (t) => {
  const lines = captureOutput(t);
  const result = await freshnessRun(t, async function* (protocol) {
    const guidance = observeBatchFields(protocol.options, "freshness");
    yield* protocolBriefing(protocol);
    const evidence = yield* diffEvidence(protocol, { remaining: true });
    const accepted = yield* protocol.call("submit_review", recoverySubmission(evidence));
    assert.equal(accepted.content[0]?.text, "Review submission accepted.");
    assert.deepEqual(guidance, []);
    yield protocolResult();
  });

  assert.equal(result.status, "completed");
  assert.deepEqual(result.submission?.limitations, []);
  assert.equal(result.diagnostics?.rejectionCounts.freshness, undefined);
  const accepted = goalEvents(lines, "diagnostic submission-decision").at(-1);
  assert.equal(accepted?.decision, "accepted");
  assert.equal(accepted.evidenceWatermark, 0);
  assert.equal(accepted.freshnessRejections, 0);
  assert.equal(Object.hasOwn(accepted, "staleFindingPaths"), false);
});

test("after a compaction a stale finding is rejected until its location is re-read", async (t) => {
  const lines = captureOutput(t);
  let early = "";
  const result = await freshnessRun(t, async function* (protocol) {
    const guidance = observeBatchFields(protocol.options, "freshness");
    yield* protocolBriefing(protocol);
    early = yield* diffEvidence(protocol, { remaining: true });
    yield compaction;
    const rejected = protocolDocument(
      yield* protocol.call("submit_review", recoverySubmission(early)),
    );
    assert.deepEqual(rejected.categories, ["freshness"]);
    assert.equal(rejected.remainingCorrections, 5);
    assert.deepEqual(rejected.nextCall, {
      tool: "read_pr_diff",
      arguments: { paths: ["review.txt"] },
    });
    assert.deepEqual(
      (rejected.gaps as { message: string; paths: string[] }[]).map(({ message, paths }) => ({
        message,
        paths,
      })),
      [{ message: FRESHNESS_REJECTION_MESSAGE, paths: ["review.txt"] }],
    );
    assert.deepEqual(guidance, [FRESHNESS_GUIDANCE]);
    const fresh = yield* diffEvidence(protocol, { paths: ["review.txt"] });
    assert.ok(Number(fresh.slice(3)) > Number(early.slice(3)));
    const accepted = yield* protocol.call("submit_review", recoverySubmission(fresh));
    assert.equal(accepted.content[0]?.text, "Review submission accepted.");
    assert.deepEqual(guidance, [FRESHNESS_GUIDANCE]);
    yield protocolResult();
  });

  assert.equal(result.status, "completed");
  assert.deepEqual(result.submission?.limitations, []);
  assert.equal(result.diagnostics?.rejectionCounts.freshness, 1);
  assert.equal(result.diagnostics.freshnessRejections, 1);
  assert.equal(result.diagnostics.validationFailures, 0);
  assert.equal(result.diagnostics.inspectionContinuations, 0);
  const decisions = goalEvents(lines, "diagnostic submission-decision");
  const rejection = decisions.find((decision) => decision.decision === "rejected");
  assert.deepEqual(rejection?.categories, ["freshness"]);
  assert.equal(rejection.freshnessRejections, 1);
  assert.equal(rejection.remainingCorrections, 5);
  assert.equal(rejection.compactionBoundaries, 1);
  assert.ok(Number(rejection.evidenceWatermark) >= Number(early.slice(3)));
  assert.equal(decisions.at(-1)?.decision, "accepted");
});

test("the third stale submission is accepted with a host limitation", async (t) => {
  const lines = captureOutput(t);
  const result = await freshnessRun(t, async function* (protocol) {
    yield* protocolBriefing(protocol);
    const early = yield* diffEvidence(protocol, { remaining: true });
    yield compaction;
    for (let attempt = 0; attempt < MAX_FRESHNESS_REJECTIONS; attempt += 1) {
      const rejected = protocolDocument(
        yield* protocol.call("submit_review", recoverySubmission(early)),
      );
      assert.deepEqual(rejected.categories, ["freshness"]);
      assert.equal(rejected.remainingCorrections, 5);
    }
    const accepted = yield* protocol.call("submit_review", recoverySubmission(early));
    assert.equal(accepted.content[0]?.text, "Review submission accepted.");
    yield protocolResult();
  });

  assert.equal(result.status, "completed");
  assert.equal(result.submission?.findings[0]?.title, "Unchecked result");
  assert.deepEqual(result.submission.limitations, [
    { paths: ["review.txt"], reason: STALE_EVIDENCE_LIMITATION },
  ]);
  assert.equal(result.diagnostics?.rejectionCounts.freshness, 2);
  assert.equal(result.diagnostics.freshnessRejections, 2);
  assert.equal(result.diagnostics.validationFailures, 0);
  const accepted = goalEvents(lines, "diagnostic submission-decision").at(-1);
  assert.equal(accepted?.decision, "accepted");
  assert.deepEqual(accepted.staleFindingPaths, ["review.txt"]);
  assert.equal(accepted.freshnessRejections, 2);
});

test("a rejection mixing freshness with other gaps spends a validation correction", async (t) => {
  const result = await freshnessRun(t, async function* (protocol) {
    yield* protocolBriefing(protocol);
    const early = yield* diffEvidence(protocol, { paths: ["review.txt"] });
    yield compaction;
    for (const remainingCorrections of [5, 4]) {
      const rejected = protocolDocument(
        yield* protocol.call("submit_review", recoverySubmission(early)),
      );
      assert.deepEqual(rejected.categories, ["freshness", "inspection"]);
      assert.equal(rejected.remainingCorrections, remainingCorrections);
    }
    yield* protocol.call("read_pr_diff", { remaining: true });
    const fresh = yield* diffEvidence(protocol, { paths: ["review.txt"] });
    const accepted = yield* protocol.call("submit_review", recoverySubmission(fresh));
    assert.equal(accepted.content[0]?.text, "Review submission accepted.");
    yield protocolResult();
  });

  assert.equal(result.status, "completed");
  assert.equal(result.diagnostics?.validationFailures, 2);
  assert.equal(result.diagnostics.freshnessRejections, 0);
  assert.equal(result.diagnostics.rejectionCounts.freshness, 2);
  assert.equal(result.diagnostics.rejectionCounts.inspection, 2);
});

test("a retained incomplete candidate keeps findings whose evidence predates a compaction", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 0 });
  const repository = await recoveryRepository(t);
  const files = await readPullRequestFilesFromSnapshots(
    repository.context,
    repository.root,
    repository.baseSha,
  );
  const ready = createDeferred<undefined>();
  const running = runReviewGoal(
    "check",
    0,
    repository.context,
    files,
    emptyConversation,
    recoveryConfig({ reviewDeadlineMinutes: 5, reviewDeadlineAt: 60_000 }),
    repository.diff,
    repository.root,
    reviewProtocolQuery(async function* (protocol) {
      yield* protocolBriefing(protocol);
      const early = yield* diffEvidence(protocol, { paths: ["review.txt"] });
      yield compaction;
      const rejected = protocolDocument(
        yield* protocol.call("submit_review", recoverySubmission(early)),
      );
      assert.deepEqual(rejected.categories, ["freshness", "inspection"]);
      ready.resolve(undefined);
      await protocol.closed;
    }),
  );
  await ready.promise;
  t.mock.timers.tick(60_000);
  const result = await running;

  assert.equal(result.status, "incomplete");
  assert.equal(result.submission?.summary, "PRIVATE SUMMARY");
  assert.equal(result.submission.findings[0]?.title, "Unchecked result");
  assert.ok(
    !result.submission.limitations.some(({ reason }) => reason === STALE_EVIDENCE_LIMITATION),
  );
});

test("a Codex compaction sets the evidence watermark", { timeout: 60_000 }, async (t) => {
  await isolatedTemporaryRoot(t);
  const script = completeReviewScript({ compact: true });
  let stateAfterRejection = false;
  const fixture = await modelFixture(t, (request) => {
    if (stateAfterRejection || !historyText(request.body).includes(FRESHNESS_REJECTION_MESSAGE))
      return script(request);
    stateAfterRejection = true;
    return { tool: "read_review_state", args: {} };
  });
  const result = await nativeReview(t, fixture.url, { maxTurns: 25 });

  assert.equal(result.status, "completed", result.error ?? "Native Codex review failed.");
  assert.ok(fixture.requests.some(({ body }) => historyText(body).includes(FRESHNESS_GUIDANCE)));
  assert.ok(
    fixture.requests.some(({ body }) => historyText(body).includes(FRESHNESS_REJECTION_MESSAGE)),
  );
  assert.equal(result.diagnostics?.rejectionCounts.freshness, MAX_FRESHNESS_REJECTIONS);
  assert.equal(result.diagnostics.freshnessRejections, MAX_FRESHNESS_REJECTIONS);
  assert.deepEqual(result.submission?.limitations, [
    { paths: ["review.txt"], reason: STALE_EVIDENCE_LIMITATION },
  ]);
});
