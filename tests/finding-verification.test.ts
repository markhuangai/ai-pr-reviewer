import { strict as assert } from "node:assert";
import test from "node:test";
import type { TestContext } from "node:test";

import type {
  Options,
  SDKMessage,
  SDKResultMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

import { aggregateReview, reviewMarker } from "../src/lib/aggregate.js";
import { CancellationError } from "../src/lib/bootstrap/cancellation.js";
import type {
  AggregatedFinding,
  ChangedFile,
  GoalResult,
  PullRequestContext,
  ReviewConfig,
  ReviewFinding,
} from "../src/lib/types.js";
import { withheldFindingKey } from "../src/lib/verification-summary.js";
import {
  MAX_VERIFIED_FINDINGS,
  VERIFICATION_BATCH_SIZE,
  VERIFICATION_DEADLINE_MS,
  runFindingVerifiers,
  verifyReviewFindings,
  withholdsFinding,
} from "../src/runtime/finding-verification.js";
import type { VerdictQuery } from "../src/runtime/verdict-session.js";

const context: PullRequestContext = {
  repository: "owner/repository",
  owner: "owner",
  name: "repository",
  number: 3,
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  baseRef: "main",
  title: "Verification",
  htmlUrl: "https://github.com/owner/repository/pull/3",
};

const baseConfig: ReviewConfig = {
  githubToken: "token",
  aiBaseUrl: "https://ai.example.test",
  aiSecret: "verification-secret",
  model: "review-model",
  reviewPrompts: [{ prompt: "correctness", files: [] }],
  parallelCount: 1,
  maxTurns: 4,
  autoApprove: false,
  interactWithPullRequest: true,
  mcpServers: {},
};
const config: ReviewConfig = { ...baseConfig, verifyFindings: true };

function messageText(message: SDKUserMessage): string {
  const content = message.message.content;
  return typeof content === "string" ? content : JSON.stringify(content);
}

interface Plan {
  readonly read?: boolean;
  readonly verdicts?: readonly Record<string, unknown>[];
  readonly repair?: Record<string, unknown>;
  readonly outcome?: "success" | "provider-error" | "reader-error" | "hang";
}

function located(index: number, overrides: Partial<AggregatedFinding> = {}): AggregatedFinding {
  return {
    title: `Finding ${index}`,
    severity: "MODERATE",
    body: "**Why it matters:** The guard is missing.\n\n**Fix:** Add the guard.",
    path: `src/file-${index}.ts`,
    line: 1,
    goals: [0],
    locationVerified: true,
    ...overrides,
  };
}

function result(subtype = "success"): SDKResultMessage {
  return {
    type: "result",
    subtype,
    errors: [],
    num_turns: 1,
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: false,
    session_id: "verification-session",
    uuid: "verification-result",
    modelUsage: {
      "verifier-model": {
        inputTokens: 7,
        outputTokens: 3,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    },
  } as unknown as SDKResultMessage;
}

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

function verificationEvents(lines: readonly string[]): Record<string, unknown>[] {
  return lines.flatMap((line) => {
    const match =
      /^\[ai-pr-reviewer\]\[verification (\d+)\] diagnostic verification-result details: (.*)$/u.exec(
        line,
      );
    return match?.[2] === undefined
      ? []
      : [{ verifier: Number(match[1]), ...(JSON.parse(match[2]) as Record<string, unknown>) }];
  });
}

function scriptedVerifiers(
  planFor: (path: string) => Plan,
  observed: { sessions: number; active: number; maxActive: number; responses: string[] } = {
    sessions: 0,
    active: 0,
    maxActive: 0,
    responses: [],
  },
): VerdictQuery {
  return ((input: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
    observed.sessions += 1;
    const server = input.options.mcpServers?.verification_output as unknown as {
      readonly instance: {
        readonly _registeredTools: Record<
          string,
          {
            handler(input: Record<string, unknown>): Promise<{
              readonly content: readonly { readonly text?: string }[];
            }>;
          }
        >;
      };
    };
    const submit = server.instance._registeredTools.submit_verification;
    assert.ok(submit);
    const read = async (path: string) => {
      const hook = input.options.hooks?.PostToolUse?.[0]?.hooks[0];
      assert.ok(hook);
      await hook(
        {
          hook_event_name: "PostToolUse",
          tool_name: "Read",
          tool_input: { file_path: path },
          tool_response: "current file contents",
          tool_use_id: "read-cited-file",
          cwd: "/workspace",
          session_id: "verification-session",
          transcript_path: "",
          permission_mode: "dontAsk",
        } as never,
        "read-cited-file",
        { signal: new AbortController().signal },
      );
    };
    return {
      async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
        observed.active += 1;
        observed.maxActive = Math.max(observed.maxActive, observed.active);
        try {
          const messages = input.prompt[Symbol.asyncIterator]();
          const first = await messages.next();
          assert.equal(first.done, false);
          const text = messageText(first.value);
          assert.match(text, new RegExp(context.headSha, "u"));
          const path = /"path":"([^"]+)"/u.exec(text)?.[1] ?? "";
          const plan = planFor(path);
          if (plan.outcome === "hang") {
            await new Promise((resolve) => {
              input.options.abortController?.signal.addEventListener("abort", resolve, {
                once: true,
              });
            });
            return;
          }
          if (plan.outcome === "reader-error") throw new Error("verifier stream failed");
          if (plan.read === true) await read(path);
          for (const verdict of plan.verdicts ?? [])
            observed.responses.push((await submit.handler(verdict)).content[0]?.text ?? "");
          if (plan.outcome === "provider-error") {
            yield {
              ...result(),
              is_error: true,
              api_error_status: 503,
              result: "Model provider unavailable",
            } as SDKResultMessage;
            return;
          }
          yield result();
          if (plan.repair === undefined) return;
          const repair = await messages.next();
          assert.equal(repair.done, false);
          assert.match(messageText(repair.value), /repair attempt 1 of 2/u);
          await read(path);
          observed.responses.push((await submit.handler(plan.repair)).content[0]?.text ?? "");
          yield result();
        } finally {
          observed.active -= 1;
        }
      },
      mcpServerStatus: () => Promise.resolve([]),
      interrupt: () => Promise.resolve(undefined),
      close: () => undefined,
    };
  }) as unknown as VerdictQuery;
}

test("keeps confirmed, uncertain, and medium-confidence refuted findings", async (t) => {
  const lines = captureOutput(t);
  const observed = { sessions: 0, active: 0, maxActive: 0, responses: [] as string[] };
  const verdicts: Record<string, Plan> = {
    "src/file-1.ts": {
      verdicts: [{ verdict: "confirmed", confidence: "high", rationale: "Real." }],
    },
    "src/file-2.ts": {
      verdicts: [{ verdict: "uncertain", confidence: "low", rationale: "Unclear." }],
    },
    "src/file-3.ts": {
      read: true,
      verdicts: [{ verdict: "refuted", confidence: "medium", rationale: "Maybe guarded." }],
      repair: { verdict: "uncertain", confidence: "medium", rationale: "Maybe guarded." },
    },
  };
  const results = await runFindingVerifiers(
    context,
    [located(1), located(2), located(3)],
    config,
    "/workspace",
    scriptedVerifiers((path) => verdicts[path] ?? {}, observed),
  );

  assert.deepEqual(
    results.map(({ status, verdict, confidence }) => [status, verdict, confidence]),
    [
      ["completed", "confirmed", "high"],
      ["completed", "uncertain", "low"],
      ["completed", "uncertain", "medium"],
    ],
  );
  assert.ok(
    observed.responses.includes(
      "Verification submission rejected. A refuted verdict requires a successful Read of the cited file and confidence high.",
    ),
  );
  assert.ok(results.every((verification) => !withholdsFinding(verification)));
  for (const [confidence, readCitedFile] of [
    ["medium", true],
    ["high", false],
  ] as const)
    assert.equal(
      withholdsFinding({
        finding: located(4),
        status: "completed",
        verdict: "refuted",
        confidence,
        readCitedFile,
        elapsedMs: 1,
      }),
      false,
    );
  assert.deepEqual(results[0]?.tokenUsage, {
    models: [
      {
        model: "verifier-model",
        inputTokens: 7,
        outputTokens: 3,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    ],
    complete: true,
  });
  const events = verificationEvents(lines);
  assert.deepEqual(
    events.map(({ verifier, withheld, verdict, status }) => [verifier, withheld, verdict, status]),
    [
      [1, false, "confirmed", "completed"],
      [2, false, "uncertain", "completed"],
      [3, false, "uncertain", "completed"],
    ],
  );
  assert.equal(events[2]?.read_cited_file, true);
  assert.equal(events[2]?.confidence, "medium");
  assert.equal(events[2]?.path, "src/file-3.ts");
});

test("withholds only a high-confidence refutation made after reading the cited file", async (t) => {
  const lines = captureOutput(t);
  const observed = { sessions: 0, active: 0, maxActive: 0, responses: [] as string[] };
  const refutation = {
    verdict: "refuted",
    confidence: "high",
    rationale: "The caller validates it.",
  };
  const plans: Record<string, Plan> = {
    "src/file-1.ts": { read: true, verdicts: [refutation] },
    "src/file-2.ts": { verdicts: [refutation], repair: refutation },
  };
  const results = await runFindingVerifiers(
    context,
    [located(1), located(2)],
    config,
    "/workspace",
    scriptedVerifiers((path) => plans[path] ?? {}, observed),
  );

  assert.deepEqual(
    results.map((verification) => [verification.status, withholdsFinding(verification)]),
    [
      ["completed", true],
      ["completed", true],
    ],
  );
  assert.equal(results[1]?.readCitedFile, true);
  assert.deepEqual(observed.responses.sort(), [
    "Verification accepted.",
    "Verification accepted.",
    "Verification submission rejected. A refuted verdict requires a successful Read of the cited file and confidence high.",
  ]);
  const events = verificationEvents(lines);
  assert.ok(events.every((event) => event.withheld === true && event.read_cited_file === true));
  assert.equal(events[0]?.rationale, "The caller validates it.");
});

test("keeps findings whose verifier failed or hit a provider error", async (t) => {
  const lines = captureOutput(t);
  const plans: Record<string, Plan> = {
    "src/file-1.ts": { outcome: "reader-error" },
    "src/file-2.ts": {
      read: true,
      verdicts: [{ verdict: "refuted", confidence: "high", rationale: "Guarded." }],
      outcome: "provider-error",
    },
  };
  const results = await runFindingVerifiers(
    context,
    [located(1), located(2)],
    config,
    "/workspace",
    scriptedVerifiers((path) => plans[path] ?? {}),
  );

  assert.deepEqual(
    results.map(({ status }) => status),
    ["failed", "failed"],
  );
  assert.ok(results.every((verification) => !withholdsFinding(verification)));
  assert.equal(results[0]?.error, "verifier stream failed");
  assert.equal(results[1]?.error, "Model provider unavailable");
  assert.ok(
    lines.some((line) =>
      line.startsWith("[ai-pr-reviewer][verification 2] session provider-error"),
    ),
  );
  assert.deepEqual(
    verificationEvents(lines).map(({ status, withheld }) => [status, withheld]),
    [
      ["failed", false],
      ["failed", false],
    ],
  );
});

test("keeps a finding whose verifier reached its deadline", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 0 });
  const lines = captureOutput(t);
  let started: (() => void) | undefined;
  const hanging = new Promise<void>((resolve) => {
    started = resolve;
  });
  const running = runFindingVerifiers(
    context,
    [located(1)],
    config,
    "/workspace",
    scriptedVerifiers(() => {
      started?.();
      return { outcome: "hang" };
    }),
  );
  await hanging;
  t.mock.timers.tick(VERIFICATION_DEADLINE_MS);
  const [result] = await running;

  assert.equal(result?.status, "failed");
  assert.equal(result.error, "Finding verification exceeded its deadline.");
  assert.equal(withholdsFinding(result), false);
  assert.ok(
    lines.some((line) => line.startsWith("[ai-pr-reviewer][verification 1] session failure")),
  );
  assert.equal(verificationEvents(lines)[0]?.withheld, false);
});

test("verifies at most 25 located findings in batches of five and counts the rest", async (t) => {
  const lines = captureOutput(t);
  const observed = { sessions: 0, active: 0, maxActive: 0, responses: [] as string[] };
  const findings = [
    ...Array.from({ length: MAX_VERIFIED_FINDINGS + 2 }, (_, index) => located(index + 1)),
    {
      title: "Unlocated",
      severity: "LOW" as const,
      body: "No location.",
      goals: [0],
      locationVerified: false,
    },
  ];
  const unverified = { ...aggregateReview(context, config, [], []), findings };
  let candidates: readonly AggregatedFinding[] = [];
  const { review } = await verifyReviewFindings({
    context,
    config,
    review: unverified,
    aggregate: (verification) => ({
      ...unverified,
      findings: [],
      withheldFindings: verification.withheld,
    }),
    secrets: ["verification-secret"],
    cwd: "/workspace",
    queryAgent: scriptedVerifiers(
      (path) =>
        path === "src/file-1.ts"
          ? {
              read: true,
              verdicts: [
                { verdict: "refuted", confidence: "high", rationale: "verification-secret guard" },
              ],
            }
          : { verdicts: [{ verdict: "confirmed", confidence: "high", rationale: "Real." }] },
      observed,
    ),
    runVerifiers: (...args) => {
      candidates = args[1];
      return runFindingVerifiers(...args);
    },
  });

  assert.equal(candidates.length, MAX_VERIFIED_FINDINGS);
  assert.deepEqual(
    candidates.map(({ title }) => title),
    findings.slice(0, MAX_VERIFIED_FINDINGS).map(({ title }) => title),
  );
  assert.equal(observed.sessions, MAX_VERIFIED_FINDINGS);
  assert.equal(observed.maxActive, VERIFICATION_BATCH_SIZE);
  assert.deepEqual(review.withheldFindings, [
    {
      severity: "MODERATE",
      title: "Finding 1",
      body: "**Why it matters:** The guard is missing.\n\n**Fix:** Add the guard.",
      path: "src/file-1.ts",
      line: 1,
      rationale: "[REDACTED] guard",
    },
  ]);
  assert.ok(
    lines.includes(
      "Verification: 25 checked, 1 withheld, 3 unverified (over cap: 2, no location: 1, budget: 0, failed: 0).",
    ),
  );
});

test("skips batches that would start after the phase budget", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const observed = { sessions: 0, active: 0, maxActive: 0, responses: [] as string[] };
  const results = await runFindingVerifiers(
    context,
    Array.from({ length: VERIFICATION_BATCH_SIZE * 2 }, (_, index) => located(index + 1)),
    config,
    "/workspace",
    scriptedVerifiers((path) => {
      if (path === "src/file-1.ts") t.mock.timers.tick(60_000);
      return { verdicts: [{ verdict: "confirmed", confidence: "high", rationale: "Real." }] };
    }, observed),
    undefined,
    60_000,
  );

  assert.equal(observed.sessions, VERIFICATION_BATCH_SIZE);
  assert.deepEqual(
    results.map(({ status }) => status),
    [...Array<string>(5).fill("completed"), ...Array<string>(5).fill("skipped")],
  );
});

test("parent cancellation during verification throws instead of publishing", async () => {
  const controller = new AbortController();
  const reason = new CancellationError("SIGTERM");
  const running = runFindingVerifiers(
    context,
    [located(1)],
    config,
    "/workspace",
    scriptedVerifiers(() => {
      setImmediate(() => {
        controller.abort(reason);
      });
      return { outcome: "hang" };
    }),
    controller,
  );
  await assert.rejects(running, (error) => error === reason);
});

test("withheld findings are removed after merging without changing completeness", () => {
  const files: ChangedFile[] = [
    {
      path: "src/a.ts",
      status: "modified",
      additions: 2,
      deletions: 0,
      changes: 2,
      addedLines: new Set([1, 40]),
    },
  ];
  const bodies: Record<string, string> = {
    "Missing guard": "**Why it matters:** A null token reaches the parser.\n\n**Fix:** Check it.",
    Leak: "**Why it matters:** The socket stays open after errors.\n\n**Fix:** Close it.",
  };
  const finding = (title: string, line: number): ReviewFinding => ({
    title,
    severity: "MODERATE",
    body: bodies[title] ?? title,
    path: "src/a.ts",
    line,
  });
  const goal = (findings: readonly ReviewFinding[]): GoalResult => ({
    prompt: "correctness",
    status: "completed",
    submission: { summary: "", findings, limitations: [] },
    inspection: { observedPaths: ["src/a.ts"], missingPaths: [] },
  });
  const goals = [
    goal([finding("Missing guard", 1)]),
    goal([finding("Missing guard", 1), finding("Leak", 40)]),
  ];
  const enabled = {
    ...config,
    autoApprove: true,
    reviewPrompts: [...config.reviewPrompts, ...config.reviewPrompts],
  };
  const before = aggregateReview(context, enabled, files, goals);
  assert.equal(before.findings.length, 2);
  const withheld = {
    severity: "MODERATE" as const,
    title: "Missing guard",
    body: bodies["Missing guard"] ?? "",
    path: "src/a.ts",
    line: 1,
    rationale: "Guarded.",
  };
  const after = aggregateReview(context, enabled, files, goals, {
    verification: {
      withheld: [withheld],
      tokenUsage: [
        {
          models: [
            {
              model: "verifier-model",
              inputTokens: 5,
              outputTokens: 1,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
            },
          ],
          complete: true,
        },
      ],
    },
  });

  assert.deepEqual(
    after.findings.map(({ title }) => title),
    ["Leak"],
  );
  assert.equal(after.partial, before.partial);
  assert.deepEqual(after.coverage, before.coverage);
  assert.deepEqual(after.withheldFindings, [withheld]);
  assert.equal(after.tokenUsage.totals.inputTokens, before.tokenUsage.totals.inputTokens + 5);
  const onlyWithheld = aggregateReview(
    context,
    enabled,
    files,
    [goal([finding("Missing guard", 1)])],
    {
      verification: { withheld: [withheld], tokenUsage: [] },
    },
  );
  assert.deepEqual(onlyWithheld.findings, []);
  assert.equal(onlyWithheld.event, "COMMENT");
  const sibling = {
    ...finding("Missing guard", 1),
    body: "**Why it matters:** Retries never stop after a timeout.\n\n**Fix:** Cap the retries.",
  };
  const siblings = aggregateReview(
    context,
    enabled,
    files,
    [goal([finding("Missing guard", 1), sibling])],
    { verification: { withheld: [withheld], tokenUsage: [] } },
  );
  assert.deepEqual(
    siblings.findings.map(({ body }) => body),
    [sibling.body],
    "Refuting one finding must not withhold a distinct finding with the same location and title.",
  );
  assert.notEqual(
    withheldFindingKey({ path: "src/a.ts:1", line: 2, title: "Leak", body: "Body." }),
    withheldFindingKey({ path: "src/a.ts", line: 1, title: "2:Leak", body: "Body." }),
  );
  const disabled = { ...baseConfig, verifyFindings: false };
  assert.equal(reviewMarker(context, disabled), reviewMarker(context, baseConfig));
  assert.notEqual(reviewMarker(context, config), reviewMarker(context, baseConfig));
  assert.equal(aggregateReview(context, baseConfig, files, goals).withheldFindings, undefined);
});
