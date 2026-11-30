/* eslint-disable max-lines */

import {
  GitHubApi,
  GitHubApiError,
  access,
  actionReader,
  assert,
  buildRunSummary,
  cleanWorkspace,
  config,
  createServer,
  emptyConversationApi,
  execFileAsync,
  indexInternals,
  join,
  mkdir,
  mkdtemp,
  readFile,
  readReviewConfig,
  reviewMarker,
  rm,
  runAction,
  test,
  tmpdir,
  type GoalResult,
  type PullRequestContext,
  type PullRequestReviewRequest,
  type ReviewBriefing,
  useWorkspace,
  writeFile,
} from "./index-test-helpers.js";
import type {
  ReviewLifecycleReviewRecord,
  ReviewLifecycleSnapshot,
  ReviewLifecycleThreadRecord,
} from "../src/lib/github-review-lifecycle.js";
import { staleReviewBody } from "../src/lib/review-lifecycle.js";
import { DiagnosticLogger } from "../src/lib/diagnostics.js";

test("correlates action phases and cleanup outcomes in diagnostics", async (t) => {
  const { context, workspace } = await cleanWorkspace(t);
  useWorkspace(t, workspace);
  const lines: string[] = [];
  const diagnostics = new DiagnosticLogger({
    component: "action",
    write: (line) => lines.push(line),
    id: (() => {
      let index = 0;
      return () => `action-${++index}`;
    })(),
  });
  const api = {
    ...emptyConversationApi("review-owner"),
    getPullRequestFiles: () => Promise.resolve([]),
  } as unknown as GitHubApi;
  const result = await runAction(
    actionReader({ "interact-with-pr": "false" }),
    [],
    {
      createApi: () => api,
      readEventContext: () => Promise.resolve(context),
      createWorkspace: () => Promise.reject(new Error("unexpected temporary workspace")),
      readFiles: () => Promise.resolve([]),
      runGoals: () =>
        Promise.resolve({
          goals: [
            {
              inspection: { observedPaths: ["review.txt"], missingPaths: [] },
              prompt: "correctness",
              status: "completed",
              submission: {
                limitations: [],
                summary: "clean",
                findings: [],
              },
            },
          ],
        }),
      writeSummary: () => Promise.resolve(),
    },
    new AbortController(),
    diagnostics,
  );
  assert.equal(result.skipped, false);
  const records = lines.map(
    (line) => JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>,
  );
  const operations = new Set(records.map((record) => record.operation));
  assert.equal(operations.has("action.run"), true);
  assert.equal(operations.has("action.config.read"), true);
  assert.equal(operations.has("action.event.read"), true);
  assert.equal(operations.has("action.diff.capture"), true);
  assert.equal(operations.has("action.goals.run"), true);
  assert.equal(operations.has("action.review.aggregate"), true);
  assert.equal(operations.has("action.summary.write"), true);
  assert.equal(operations.has("action.context.cleanup"), true);
  assert.equal(records.at(-1)?.outcome, "success");
});

test("redaction secrets include configured AI and MCP endpoints", () => {
  const secrets = indexInternals.reviewSecrets(config);
  assert.ok(secrets.includes(config.aiBaseUrl));
  assert.ok(secrets.includes(config.mcpServers.security?.url ?? ""));
  assert.ok(secrets.includes("ai-url%2Fsecret"));
  assert.ok(secrets.includes("ai-url/secret"));
  assert.ok(secrets.includes("mcp-url%2Fsecret"));
  assert.ok(secrets.includes("mcp-url/secret"));
  assert.ok(secrets.includes("subscription-secret"));
  assert.ok(secrets.includes("bare-key-secret"));
  assert.ok(secrets.includes("camel-api-secret"));
  assert.ok(secrets.includes("camel-access-secret"));
  assert.ok(secrets.includes("camel-client-secret"));
  assert.equal(secrets.includes("2023-06-01"), false);
  assert.equal(secrets.includes("public-tenant"), false);
  assert.equal(secrets.includes("public-monkey"), false);
  assert.ok(secrets.includes("Bearer mcp-header-secret"));
  assert.ok(secrets.includes("mcp-header-secret"));
  assert.ok(secrets.includes("proxy-credentials"));
  assert.equal(secrets.includes("value"), false);
  assert.equal(
    indexInternals.redact(
      `AI failed at ${config.aiBaseUrl}; MCP failed at ${config.mcpServers.security?.url}.`,
      secrets,
    ),
    "AI failed at [REDACTED]; MCP failed at [REDACTED].",
  );
  assert.equal(
    indexInternals.redact(`${config.aiBaseUrl}/mcp?signature=leaked`, [
      config.aiBaseUrl,
      `${config.aiBaseUrl}/mcp?signature=leaked`,
    ]),
    "[REDACTED]",
  );
  assert.equal(
    indexInternals.redact("MCP returned mcp-header-secret.", secrets),
    "MCP returned [REDACTED].",
  );
  assert.equal(
    indexInternals.redact("Provider returned mcp-url/secret.", secrets),
    "Provider returned [REDACTED].",
  );
  assert.equal(
    indexInternals.redact("a data a prod production prod-prod", ["a", "prod"]),
    "[REDACTED] data [REDACTED] [REDACTED] production [REDACTED]-[REDACTED]",
  );
});

test("redacts generated AI prompts without dropping them", () => {
  const [goal, failedGoal] = indexInternals.redactGoals(
    [
      {
        inspection: { observedPaths: ["review.txt"], missingPaths: [...["private-token/path"]] },
        prompt: "private-token security",
        status: "completed",
        tokenUsage: {
          complete: true,
          models: [
            {
              model: "provider-private-token",
              canonicalModel: "private-token-canonical",
              inputTokens: 1,
              outputTokens: 2,
              cacheReadInputTokens: 3,
              cacheCreationInputTokens: 4,
            },
          ],
        },
        submission: {
          limitations: [
            { paths: ["private-token/path"], reason: "private-token investigation did not finish" },
          ],
          summary: "finding",
          findings: [
            {
              title: "Replace secret",
              severity: "HIGH",
              body: "The value private-token is exposed.",
              agentPrompt:
                "Impact: private-token is exposed.\nRequested fix: Remove private-token.",
              path: "src/change.ts",
              line: 1,
            },
            {
              title: "Keep safe replacement",
              severity: "LOW",
              body: "The value is stale.",
              agentPrompt: "Impact: The value is stale.\nRequested fix: Return the current value.",
              path: "src/change.ts",
              line: 2,
            },
          ],
        },
      },
      {
        inspection: { observedPaths: ["review.txt"], missingPaths: [] },
        prompt: "failure",
        status: "failed",
        error: "private-token failed",
        tokenUsage: {
          complete: false,
          models: [
            {
              model: "private-token-model",
              inputTokens: 0,
              outputTokens: 0,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
            },
          ],
        },
      },
    ],
    ["private-token"],
  );

  assert.equal(goal?.submission?.findings[0]?.body, "The value [REDACTED] is exposed.");
  assert.equal(goal?.prompt, "[REDACTED] security");
  assert.equal(goal?.submission?.limitations[0]?.paths[0], "[REDACTED]/path");
  assert.equal(goal?.submission?.limitations[0]?.reason, "[REDACTED] investigation did not finish");
  assert.deepEqual(goal?.inspection?.missingPaths, ["[REDACTED]/path"]);
  assert.equal(goal?.tokenUsage?.models[0]?.model, "provider-[REDACTED]");
  assert.equal(goal?.tokenUsage?.models[0]?.canonicalModel, "[REDACTED]-canonical");
  assert.equal(
    goal?.submission?.findings[0]?.agentPrompt,
    "Impact: [REDACTED] is exposed.\nRequested fix: Remove [REDACTED].",
  );
  assert.equal(
    goal?.submission?.findings[1]?.agentPrompt,
    "Impact: The value is stale.\nRequested fix: Return the current value.",
  );
  assert.equal(failedGoal?.error, "[REDACTED] failed");
  assert.equal(failedGoal?.tokenUsage?.models[0]?.model, "[REDACTED]-model");
  assert.equal(failedGoal?.submission, undefined);
});

test("preserves diagnostic totals when supported opaque secrets redact category keys alike", () => {
  const collisionConfig = readReviewConfig(
    actionReader({
      "ai-secret": "schema",
      "mcp-servers": JSON.stringify({
        memory: {
          type: "http",
          url: "https://example.test/mcp",
          headers: { "X-Token": "coverage" },
        },
      }),
    }),
  );
  const original: GoalResult = {
    prompt: "check",
    status: "failed",
    diagnostics: {
      submissionAttempts: 6,
      repairAttempts: 5,
      evidenceReferences: 1,
      termination: "schema",
      rejectionCounts: { schema: 2, coverage: 3, location: 1 },
    },
  };
  const [redacted] = indexInternals.redactGoals(
    [original],
    indexInternals.reviewSecrets(collisionConfig),
  );
  assert.deepEqual(redacted?.diagnostics?.rejectionCounts, { "[REDACTED]": 5, location: 1 });
  assert.equal(redacted?.diagnostics?.submissionAttempts, 6);
  assert.equal(redacted?.diagnostics?.termination, "[REDACTED]");
  assert.deepEqual(original.diagnostics?.rejectionCounts, { schema: 2, coverage: 3, location: 1 });
});

test("keeps secret-bearing coverage paths for completeness without publishing them", async (t) => {
  const { context, workspace } = await cleanWorkspace(t);
  useWorkspace(t, workspace);
  const changedPath = "src/test-ai-secret.ts";
  const files = [
    {
      path: changedPath,
      status: "modified" as const,
      additions: 1,
      deletions: 0,
      changes: 1,
      addedLines: new Set([1]),
    },
  ];
  let summary = "";
  let publishedGoals: readonly GoalResult[] = [];

  const result = await runAction(actionReader({ "interact-with-pr": "false" }), [], {
    createApi: () => emptyConversationApi("review-action") as unknown as GitHubApi,
    readEventContext: () => Promise.resolve(context),
    createWorkspace: () => Promise.reject(new Error("unexpected temporary workspace")),
    readFiles: () => Promise.resolve(files),
    runGoals: () =>
      Promise.resolve({
        goals: [
          {
            inspection: {
              observedPaths: [...[changedPath]],
              missingPaths: [],
              lineCoverage: [{ path: changedPath, addedLines: [[1, 2]], deletedLines: [] }],
            },
            prompt: "correctness",
            status: "completed" as const,
            submission: {
              limitations: [],
              summary: "clean",
              findings: [],
            },
          },
        ],
      }),
    writeSummary: (summaryContext, review, goals) => {
      summary = buildRunSummary(summaryContext, review, goals);
      publishedGoals = goals;
      return Promise.resolve();
    },
  });

  const output = JSON.stringify({ review: result.review, summary, goals: publishedGoals });
  assert.equal(result.review?.partial, false);
  assert.equal(result.review.coverage.files[0]?.linesRead, 1);
  assert.match(output, /\[REDACTED\]\.ts/u);
  assert.doesNotMatch(output, /test-ai-secret/u);
});

test("workspace validation rejects ignored content", async (t) => {
  const { context, workspace } = await cleanWorkspace(t);

  await indexInternals.assertWorkspace(context, workspace);
  await mkdir(join(workspace, "build"), { recursive: true });
  await writeFile(join(workspace, "build", "ignored.txt"), "ignored build output\n");

  await assert.rejects(
    indexInternals.assertWorkspace(context, workspace),
    /tracked, untracked, or ignored content/,
  );
});

test("attempts workspace cleanup when context cleanup fails", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ai-pr-reviewer-cleanup-test-"));
  const temporaryWorkspace = join(root, "workspace");
  await mkdir(temporaryWorkspace);
  t.after(() => rm(root, { force: true, recursive: true }));
  const lines: string[] = [];
  const diagnostics = new DiagnosticLogger({
    component: "action",
    write: (line) => lines.push(line),
  });

  await assert.rejects(
    indexInternals.cleanupReviewArtifacts(
      { cleanup: () => Promise.reject(new Error("context cleanup failed")) },
      { cleanup: () => rm(temporaryWorkspace, { force: true, recursive: true }) },
      diagnostics,
    ),
    /context cleanup failed/u,
  );
  await assert.rejects(access(temporaryWorkspace));
  const records = lines.map(
    (line) => JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>,
  );
  const cleanupFailure = records.find(
    (record) => record.operation === "action.context.cleanup" && record.outcome === "failure",
  );
  assert.ok(cleanupFailure);
  assert.equal(
    ((cleanupFailure.details as Record<string, unknown>).error as Record<string, unknown>).message,
    "context cleanup failed",
  );
});

test("summary-only URL reviews make GET requests and write one run summary", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "ai-pr-reviewer-index-"));
  t.after(() => rm(workspace, { force: true, recursive: true }));
  await execFileAsync("git", ["clone", "--quiet", "--shared", process.cwd(), workspace]);
  const sourceHead = (
    await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: process.cwd(),
      encoding: "utf8",
    })
  ).stdout.trim();
  await execFileAsync("git", ["checkout", "--quiet", "--detach", sourceHead], { cwd: workspace });
  const { stdout: baseOutput } = await execFileAsync("git", ["rev-parse", "HEAD^"], {
    cwd: workspace,
    encoding: "utf8",
  });
  const { stdout: headOutput } = await execFileAsync("git", ["rev-parse", "HEAD"], {
    cwd: workspace,
    encoding: "utf8",
  });
  const baseSha = baseOutput.trim();
  const headSha = headOutput.trim();
  const requests: Array<{
    readonly method: string | undefined;
    readonly path: string | undefined;
    readonly authorization: string | undefined;
  }> = [];
  const server = createServer((request, response) => {
    requests.push({
      method: request.method,
      path: request.url,
      authorization: request.headers.authorization,
    });
    response.statusCode = 200;
    response.setHeader("Content-Type", "application/json");
    if (request.method === "POST" && request.url === "/graphql") {
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      request.on("end", () => {
        const payload = JSON.parse(body) as { readonly query?: string };
        const connection = {
          nodes: [],
          pageInfo: { hasNextPage: false, endCursor: null },
        };
        if (payload.query?.includes("AiPrReviewerReviews") === true) {
          response.end(
            JSON.stringify({
              data: { repository: { pullRequest: { reviews: connection } } },
            }),
          );
          return;
        }
        if (payload.query?.includes("AiPrReviewerThreads") === true) {
          response.end(
            JSON.stringify({
              data: { repository: { pullRequest: { reviewThreads: connection } } },
            }),
          );
          return;
        }
        response.statusCode = 400;
        response.end(JSON.stringify({ message: "unknown GraphQL query" }));
      });
      return;
    }
    if (request.url === "/user") {
      response.end(JSON.stringify({ login: "review-action" }));
      return;
    }
    if (request.url?.includes("/reviews?")) {
      response.end("[]");
      return;
    }
    if (request.url?.includes("/pulls/9/comments?")) {
      response.end("[]");
      return;
    }
    if (request.url?.includes("/issues/9/comments?")) {
      response.end(
        JSON.stringify([
          {
            id: 1,
            user: { login: "pr-owner", type: "User" },
            body: "Owner context contains test-ai-secret.",
            created_at: "2026-08-17T00:00:00Z",
            updated_at: "2026-08-17T00:00:00Z",
            performed_via_github_app: null,
          },
        ]),
      );
      return;
    }
    if (request.url?.includes("/files?")) {
      response.end(
        JSON.stringify([
          {
            filename: "live-only.txt",
            status: "modified",
            additions: 1,
            deletions: 1,
            changes: 2,
            patch: "@@ -1 +1 @@\n-base\n+head",
          },
        ]),
      );
      return;
    }
    if (request.url?.endsWith("/issues/12")) {
      response.end(
        JSON.stringify({
          title: "Linked test-ai-secret",
          body: "Linked context contains test-ai-secret.",
          state: "open",
          html_url: "https://github.com/target/project/issues/12",
        }),
      );
      return;
    }
    response.end(
      JSON.stringify({
        title: "External test-ai-secret",
        body: "Fixes #12; PR context contains test-ai-secret.",
        changed_files: 1,
        head: { sha: headSha },
        base: { sha: baseSha, ref: "main" },
      }),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) resolve();
          else reject(error);
        });
      }),
  );
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const localApiUrl = `http://127.0.0.1:${address.port}`;
  const previousServerUrl = process.env.GITHUB_SERVER_URL;
  process.env.GITHUB_SERVER_URL = "https://github.com";
  t.after(() => {
    if (previousServerUrl === undefined) delete process.env.GITHUB_SERVER_URL;
    else process.env.GITHUB_SERVER_URL = previousServerUrl;
  });
  const values: Readonly<Record<string, string>> = {
    "github-pat": "test-token",
    "ai-base-url": "https://ai.example.test",
    "ai-secret": "test-ai-secret",
    model: "review-model",
    "review-prompts": JSON.stringify([{ prompt: "correctness" }]),
    "interact-with-pr": "false",
    "pull-request-url": "https://github.com/target/project/pull/9",
  };
  const goals: readonly GoalResult[] = [
    {
      inspection: { observedPaths: ["review.txt"], missingPaths: [] },
      prompt: "correctness",
      status: "completed",
      submission: {
        limitations: [],
        summary: "one issue",
        findings: [
          {
            title: "Unchecked result",
            severity: "HIGH",
            body: "The returned value is ignored.",
            path: "review.txt",
            line: 1,
          },
        ],
      },
    },
  ];
  let cleanupCount = 0;
  let goalRuns = 0;
  let summaryWrites = 0;
  let renderedSummary = "";

  const result = await runAction({ get: (name) => values[name] ?? "" }, [], {
    createApi: (token) => new GitHubApi(token, localApiUrl, undefined, `${localApiUrl}/graphql`),
    readEventContext: () => Promise.resolve(undefined),
    readFiles: () =>
      Promise.resolve([
        {
          path: "review.txt",
          status: "modified",
          additions: 1,
          deletions: 1,
          changes: 2,
          addedLines: new Set([1]),
        },
      ]),
    createWorkspace: (context, token) => {
      assert.equal(context.repository, "target/project");
      assert.equal(context.title, "External test-ai-secret");
      assert.equal(context.headSha, headSha);
      assert.equal(token, "test-token");
      return Promise.resolve({
        path: workspace,
        cleanup: () => {
          cleanupCount += 1;
          return Promise.resolve();
        },
      });
    },
    runGoals: (
      context,
      files,
      conversation,
      _config,
      contextFiles,
      cwd,
      _queryAgent,
      _abortController,
      briefing: ReviewBriefing | undefined,
    ) => {
      goalRuns += 1;
      assert.equal(context.repository, "target/project");
      assert.equal(context.title, "External [REDACTED]");
      assert.equal(files.length, 1);
      assert.equal(files[0]?.path, "review.txt");
      assert.equal(files[0]?.additions, 1);
      assert.equal(files[0]?.deletions, 1);
      assert.deepEqual([...(files[0]?.addedLines ?? [])], [1]);
      assert.equal(conversation.entries.length, 1);
      const entry = conversation.entries[0];
      assert.equal(entry?.kind, "pr_comment");
      if (entry?.kind !== "pr_comment") assert.fail("Expected a PR-level comment.");
      assert.equal(entry.message.body, "Owner context contains [REDACTED].");
      assert.equal(context.body, "Fixes #12; PR context contains [REDACTED].");
      assert.ok(briefing);
      assert.deepEqual(briefing.linkedIssues, [
        {
          number: 12,
          title: "Linked [REDACTED]",
          body: "Linked context contains [REDACTED].",
          state: "open",
          htmlUrl: "https://github.com/target/project/issues/12",
        },
      ]);
      assert.deepEqual(contextFiles, [[]]);
      assert.equal(cwd, workspace);
      return Promise.resolve({ goals: goals });
    },
    writeSummary: (context, review, completedGoals) => {
      summaryWrites += 1;
      renderedSummary = buildRunSummary(context, review, completedGoals);
      return Promise.resolve();
    },
  });

  assert.equal(result.skipped, false);
  assert.equal(result.review?.findings.length, 1);
  assert.equal(goalRuns, 1);
  assert.equal(summaryWrites, 1);
  assert.equal(cleanupCount, 1);
  assert.match(renderedSummary, /Unchecked result/u);
  assert.equal(requests.length, 6);
  assert.equal(requests.filter((request) => request.method === "GET").length, 4);
  assert.equal(requests.filter((request) => request.method === "POST").length, 2);
  assert.equal(
    requests.every((request) => request.authorization === "Bearer test-token"),
    true,
  );
  assert.equal(
    requests.some((request) => request.path === "/user"),
    true,
  );
  assert.equal(requests.filter((request) => request.path === "/graphql").length, 2);
  assert.equal(
    requests.some((request) => request.path?.includes("/reviews?") === true),
    false,
  );
  assert.equal(
    requests.some((request) => request.path?.includes("/pulls/9/comments?") === true),
    false,
  );
  assert.equal(
    requests.filter((request) => request.path?.includes("/issues/9/comments?") === true).length,
    1,
  );
  assert.equal(
    requests.some((request) => request.path?.includes("/files?") === true),
    false,
  );
});

test("denied optional issues warn once while summary and interactive reviews keep existing completeness rules", async (t) => {
  const { context: originalContext, workspace } = await cleanWorkspace(t);
  const context = { ...originalContext, body: "Fixes #12 and #13" };
  useWorkspace(t, workspace);
  const published: PullRequestReviewRequest[] = [];
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/graphql") {
      const connection = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
      response.end(
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviews: connection,
                reviewThreads: connection,
              },
            },
          },
        }),
      );
    } else if (request.url === "/user") {
      response.end(JSON.stringify({ login: "review-owner" }));
    } else if (request.url?.endsWith("/issues/12") || request.url?.endsWith("/issues/13")) {
      response.statusCode = 403;
      response.end(JSON.stringify({ message: "denied-body-secret test-token" }));
    } else if (request.method === "POST" && request.url?.endsWith("/reviews")) {
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString("utf8");
      });
      request.on("end", () => {
        published.push(JSON.parse(body) as PullRequestReviewRequest);
        response.end("{}");
      });
    } else if (request.url?.includes("/comments?") || request.url?.includes("/reviews?")) {
      response.end("[]");
    } else if (request.url?.endsWith("/pulls/9")) {
      response.end(
        JSON.stringify({
          title: context.title,
          body: "Fixes #12 and #13",
          head: { sha: context.headSha },
          base: { sha: context.baseSha, ref: context.baseRef },
        }),
      );
    } else {
      response.statusCode = 404;
      response.end(JSON.stringify({ message: "Unexpected test route" }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      ),
  );
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const apiUrl = `http://127.0.0.1:${address.port}`;
  for (const interact of [false, true]) {
    for (const incomplete of [false, true]) {
      await t.test(
        `${interact ? "interactive" : "summary"}, ${incomplete ? "incomplete" : "complete"}`,
        async (scenario) => {
          const output: string[] = [];
          const diagnosticLines: string[] = [];
          const diagnostics = new DiagnosticLogger({
            component: "action",
            write: (line) => diagnosticLines.push(line),
          });
          scenario.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => {
            output.push(chunk.toString());
            return true;
          });
          published.length = 0;
          let goalRuns = 0;
          const summaries: string[] = [];
          const pending = runAction(
            actionReader({ "interact-with-pr": String(interact), "auto-approve": "true" }),
            ["#12", "denied-body-secret"],
            {
              createApi: (token, signal, logger) =>
                new GitHubApi(token, apiUrl, signal, `${apiUrl}/graphql`, logger),
              readEventContext: () => Promise.resolve(context),
              createWorkspace: () => Promise.reject(new Error("Unexpected temporary workspace")),
              runGoals: (
                _context,
                _files,
                _conversation,
                _config,
                _contextFiles,
                _cwd,
                _queryAgent,
                _controller,
                briefing,
              ) => {
                goalRuns += 1;
                assert.deepEqual(briefing?.linkedIssues, []);
                assert.deepEqual(briefing?.unavailableLinkedIssues, [
                  { number: 12, status: 403 },
                  { number: 13, status: 403 },
                ]);
                return Promise.resolve({
                  goals: [
                    {
                      prompt: "correctness",
                      status: incomplete ? "incomplete" : "completed",
                      inspection: { observedPaths: [], missingPaths: [] },
                      submission: {
                        summary: "Reviewed code",
                        findings: [],
                        limitations: [
                          { paths: [], reason: "Optional service verification is unavailable." },
                        ],
                      },
                    },
                  ],
                });
              },
              writeSummary: (summaryContext, review, goals) => {
                summaries.push(buildRunSummary(summaryContext, review, goals));
                return Promise.resolve();
              },
            },
            new AbortController(),
            diagnostics,
          );
          if (incomplete) {
            await assert.rejects(pending, /partial result/u);
          } else {
            const result = await pending;
            assert.equal(result.skipped, false);
            assert.equal(result.review?.partial, false);
            assert.equal(result.review?.allGoalsFailed, false);
          }
          assert.equal(goalRuns, 1);
          assert.equal(summaries.length, 1);
          assert.match(summaries[0] ?? "", /📝 Review limitations · 1/u);
          assert.match(summaries[0] ?? "", /Optional service verification is unavailable/u);
          assert.match(
            summaries[0] ?? "",
            incomplete ? /Result: incomplete/u : /Result: complete/u,
          );
          if (interact) {
            assert.match(published[0]?.body ?? "", /📝 Review limitations · 1/u);
            assert.doesNotMatch(published[0]?.body ?? "", /declared limitation/u);
          }
          assert.deepEqual(
            published.map((review) => review.event),
            interact ? [incomplete ? "COMMENT" : "APPROVE"] : [],
          );
          const warnings = output.filter((line) => line.startsWith("::warning::"));
          assert.equal(warnings.length, 1);
          assert.match(warnings[0] ?? "", /\[REDACTED\], #13 \(HTTP 403\)/u);
          assert.doesNotMatch(warnings[0] ?? "", /#12|denied-body-secret|test-token/u);
          const records = diagnosticLines.map(
            (line) => JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>,
          );
          const denied = records.filter(
            (record) => (record.details as Record<string, unknown> | undefined)?.status === 403,
          );
          assert.equal(denied.length, 2);
          assert.ok(
            denied.every(
              (record) => record.operation === "rest.issue.lookup" && record.outcome === "skipped",
            ),
          );
          assert.doesNotMatch(diagnosticLines.join(""), /denied-body-secret|test-token/u);
        },
      );
    }
  }
});

test("skips an identical current-head review by the authenticated user", async (t) => {
  const { context, workspace } = await cleanWorkspace(t);
  useWorkspace(t, workspace);
  const reader = actionReader();
  const marker = reviewMarker(context, readReviewConfig(reader));
  let goalRuns = 0;
  const api = {
    ...emptyConversationApi("Review-Owner"),
    getPullRequestRefs: () =>
      Promise.resolve({ headSha: context.headSha, baseSha: context.baseSha }),
    getReviewLifecycleSnapshot: () =>
      Promise.resolve({
        reviews: [
          {
            nodeId: "review-node-1",
            databaseId: 1,
            author: { login: "review-owner", type: "User" },
            body: marker,
            commitId: context.headSha,
            state: "COMMENTED",
            isMinimized: false,
          },
        ],
        threads: [],
      }),
  } as unknown as GitHubApi;
  const diagnosticLines: string[] = [];
  const diagnostics = new DiagnosticLogger({
    component: "action",
    write: (line) => diagnosticLines.push(line),
  });

  const result = await runAction(
    reader,
    [],
    {
      createApi: () => api,
      readEventContext: () => Promise.resolve(context),
      createWorkspace: () => Promise.reject(new Error("unexpected temporary workspace")),
      runGoals: () => {
        goalRuns += 1;
        return Promise.resolve({ goals: [] });
      },
      writeSummary: () => Promise.resolve(),
    },
    new AbortController(),
    diagnostics,
  );

  assert.deepEqual(result, { skipped: true });
  assert.equal(goalRuns, 0);
  const records = diagnosticLines.map(
    (line) => JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>,
  );
  assert.equal(
    records.some((record) => record.operation === "action.run" && record.outcome === "skipped"),
    true,
  );
});

test("passes immutable context snapshots to goals and cleans them after the run", async (t) => {
  const { context, workspace } = await cleanWorkspace(t);
  useWorkspace(t, workspace);
  const contextRoot = await mkdtemp(join(tmpdir(), "ai-pr-reviewer-index-context-"));
  t.after(() => rm(contextRoot, { force: true, recursive: true }));
  const contextPath = join(contextRoot, "ticket.json");
  const originalContent = '{"ticket":"PROJ-123"}\n';
  await writeFile(contextPath, originalContent);
  let snapshotPath = "";
  const api = {
    ...emptyConversationApi(),
    getPullRequestRefs: () =>
      Promise.resolve({ headSha: context.headSha, baseSha: context.baseSha }),
    getPullRequestFiles: () => Promise.resolve([]),
  } as unknown as GitHubApi;

  const result = await runAction(
    actionReader({
      "interact-with-pr": "false",
      "review-prompts": JSON.stringify([
        { prompt: "Review ticket requirements.", files: [contextPath] },
      ]),
    }),
    [],
    {
      createApi: () => api,
      readEventContext: () => Promise.resolve(context),
      createWorkspace: () => Promise.reject(new Error("unexpected temporary workspace")),
      runGoals: async (_context, _files, _conversation, config, contextFiles, cwd) => {
        assert.equal(cwd, workspace);
        assert.deepEqual(config.reviewPrompts, [
          { prompt: "Review ticket requirements.", files: [contextPath] },
        ]);
        const file = contextFiles[0]?.[0];
        assert.ok(file);
        snapshotPath = file.snapshotPath;
        assert.equal(file.path, contextPath);
        assert.equal(await readFile(snapshotPath, "utf8"), originalContent);
        await writeFile(contextPath, "changed after capture\n");
        assert.equal(await readFile(snapshotPath, "utf8"), originalContent);
        return {
          goals: [
            {
              inspection: { observedPaths: ["review.txt"], missingPaths: [] },
              prompt: "Review ticket requirements.",
              status: "completed",
              submission: {
                limitations: [],
                summary: "clean",
                findings: [],
              },
            },
          ],
        };
      },
      writeSummary: () => Promise.resolve(),
    },
  );

  assert.equal(result.skipped, false);
  assert.notEqual(snapshotPath, "");
  await assert.rejects(access(snapshotPath));
  await indexInternals.assertWorkspace(context, workspace);
});

test("falls back from a rejected approval to a comment review", async (t) => {
  const { context, workspace } = await cleanWorkspace(t);
  useWorkspace(t, workspace);
  const requests: PullRequestReviewRequest[] = [];
  let summaries = 0;
  const api = {
    ...emptyConversationApi(),
    getPullRequestRefs: () =>
      Promise.resolve({ headSha: context.headSha, baseSha: context.baseSha }),
    getPullRequestHeadSha: () => Promise.resolve(context.headSha),
    getPullRequestFiles: () => Promise.resolve([]),
    createReview: (_context: PullRequestContext, request: PullRequestReviewRequest) => {
      requests.push(request);
      if (requests.length === 1) {
        return Promise.reject(
          new GitHubApiError(422, "GitHub API request failed: Reviews may not be approved"),
        );
      }
      return Promise.resolve();
    },
  } as unknown as GitHubApi;

  const result = await runAction(actionReader({ "auto-approve": "true" }), [], {
    createApi: () => api,
    readEventContext: () => Promise.resolve(context),
    createWorkspace: () => Promise.reject(new Error("unexpected temporary workspace")),
    runGoals: () =>
      Promise.resolve({
        goals: [
          {
            inspection: { observedPaths: ["review.txt"], missingPaths: [] },
            prompt: "correctness",
            status: "completed",
            submission: {
              limitations: [{ paths: [], reason: "This feature is intentionally unsupported." }],
              summary: "clean",
              findings: [],
            },
          },
        ],
      }),
    writeSummary: () => {
      summaries += 1;
      return Promise.resolve();
    },
  });

  assert.equal(result.skipped, false);
  assert.equal(summaries, 1);
  assert.ok(requests.every((request) => request.body.includes("📝 Review limitations · 1")));
  assert.deepEqual(
    requests.map((request) => request.event),
    ["APPROVE", "COMMENT"],
  );
  assert.match(requests[1]?.body ?? "", /rejected the requested approval/u);
});

test("downgrades a stale auto-approval to a captured comment", async (t) => {
  const { context, workspace } = await cleanWorkspace(t);
  useWorkspace(t, workspace);
  const requests: PullRequestReviewRequest[] = [];
  const api = {
    ...emptyConversationApi(),
    getPullRequestRefs: () =>
      Promise.resolve({ headSha: "f".repeat(40), baseSha: context.baseSha }),
    getPullRequestFiles: () => Promise.resolve([]),
    createReview: (_context: PullRequestContext, request: PullRequestReviewRequest) => {
      requests.push(request);
      return Promise.resolve();
    },
  } as unknown as GitHubApi;

  const result = await runAction(actionReader({ "auto-approve": "true" }), [], {
    createApi: () => api,
    readEventContext: () => Promise.resolve(context),
    createWorkspace: () => Promise.reject(new Error("unexpected temporary workspace")),
    runGoals: () =>
      Promise.resolve({
        goals: [
          {
            inspection: { observedPaths: ["review.txt"], missingPaths: [] },
            prompt: "correctness",
            status: "completed",
            submission: {
              limitations: [],
              summary: "clean",
              findings: [],
            },
          },
        ],
      }),
    writeSummary: () => Promise.resolve(),
  });

  assert.equal(result.skipped, false);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.event, "COMMENT");
  assert.match(requests[0]?.body ?? "", /refs changed after capture/u);
});

test("downgrades approval when the captured base changed", async (t) => {
  const { context, workspace } = await cleanWorkspace(t);
  useWorkspace(t, workspace);
  const requests: PullRequestReviewRequest[] = [];
  const api = {
    ...emptyConversationApi(),
    getPullRequestRefs: () =>
      Promise.resolve({ headSha: context.headSha, baseSha: "f".repeat(40) }),
    getPullRequestFiles: () => Promise.resolve([]),
    createReview: (_context: PullRequestContext, request: PullRequestReviewRequest) => {
      requests.push(request);
      return Promise.resolve();
    },
  } as unknown as GitHubApi;

  const result = await runAction(actionReader({ "auto-approve": "true" }), [], {
    createApi: () => api,
    readEventContext: () => Promise.resolve(context),
    createWorkspace: () => Promise.reject(new Error("unexpected temporary workspace")),
    runGoals: () =>
      Promise.resolve({
        goals: [
          {
            inspection: { observedPaths: ["review.txt"], missingPaths: [] },
            prompt: "correctness",
            status: "completed",
            submission: {
              limitations: [],
              summary: "clean",
              findings: [],
            },
          },
        ],
      }),
    writeSummary: () => Promise.resolve(),
  });

  assert.equal(result.skipped, false);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.event, "COMMENT");
  assert.match(requests[0]?.body ?? "", /refs changed after capture/u);
});

test("propagates non-approval review failures", async (t) => {
  const { context, workspace } = await cleanWorkspace(t);
  useWorkspace(t, workspace);
  const api = {
    ...emptyConversationApi(),
    getPullRequestRefs: () =>
      Promise.resolve({ headSha: context.headSha, baseSha: context.baseSha }),
    getPullRequestFiles: () => Promise.resolve([]),
    createReview: () => Promise.reject(new GitHubApiError(500, "GitHub unavailable")),
  } as unknown as GitHubApi;
  await assert.rejects(
    runAction(actionReader(), [], {
      createApi: () => api,
      readEventContext: () => Promise.resolve(context),
      createWorkspace: () => Promise.reject(new Error("unexpected temporary workspace")),
      runGoals: () =>
        Promise.resolve({
          goals: [
            {
              inspection: { observedPaths: ["review.txt"], missingPaths: [] },
              prompt: "correctness",
              status: "completed",
              submission: {
                limitations: [],
                summary: "finding",
                findings: [],
              },
            },
          ],
        }),
      writeSummary: () => Promise.resolve(),
    }),
    /GitHub unavailable/u,
  );
});

test("reviews the captured pull request discussion without rechecking it", async (t) => {
  const { context, workspace } = await cleanWorkspace(t);
  useWorkspace(t, workspace);
  let issueCommentReads = 0;
  let postedReviews = 0;
  const api = {
    ...emptyConversationApi(),
    getPullRequestRefs: () =>
      Promise.resolve({ headSha: context.headSha, baseSha: context.baseSha }),
    getPullRequestFiles: () => Promise.resolve([]),
    listIssueComments: () => {
      issueCommentReads += 1;
      return Promise.resolve(
        issueCommentReads === 1
          ? []
          : [
              {
                id: 1,
                author: { login: "pr-owner", type: "User" },
                body: "New owner context",
                createdAt: "2026-08-17T00:00:00Z",
                updatedAt: "2026-08-17T00:00:00Z",
                performedViaGitHubApp: false,
              },
            ],
      );
    },
    createReview: () => {
      postedReviews += 1;
      return Promise.resolve();
    },
  } as unknown as GitHubApi;

  const result = await runAction(actionReader(), [], {
    createApi: () => api,
    readEventContext: () => Promise.resolve(context),
    createWorkspace: () => Promise.reject(new Error("unexpected temporary workspace")),
    runGoals: () =>
      Promise.resolve({
        goals: [
          {
            inspection: { observedPaths: ["review.txt"], missingPaths: [] },
            prompt: "correctness",
            status: "completed",
            submission: {
              limitations: [],
              summary: "clean",
              findings: [],
            },
          },
        ],
      }),
    writeSummary: () => Promise.resolve(),
  });
  assert.equal(result.skipped, false);
  assert.equal(issueCommentReads, 1);
  assert.equal(postedReviews, 1);
});

test("reviews the captured event refs without querying their live state", async (t) => {
  const { context, workspace } = await cleanWorkspace(t);
  useWorkspace(t, workspace);
  let refReads = 0;
  let postedReviews = 0;
  const snapshotApi = {
    ...emptyConversationApi(),
    getPullRequestRefs: () => {
      refReads += 1;
      return Promise.resolve({ headSha: "f".repeat(40), baseSha: context.baseSha });
    },
    getPullRequestFiles: () => Promise.resolve([]),
    createReview: () => {
      postedReviews += 1;
      return Promise.resolve();
    },
  } as unknown as GitHubApi;
  const result = await runAction(actionReader(), [], {
    createApi: () => snapshotApi,
    readEventContext: () => Promise.resolve(context),
    createWorkspace: () => Promise.reject(new Error("unexpected temporary workspace")),
    runGoals: () =>
      Promise.resolve({
        goals: [
          {
            inspection: { observedPaths: ["review.txt"], missingPaths: [] },
            prompt: "correctness",
            status: "completed",
            submission: {
              limitations: [],
              summary: "clean",
              findings: [],
            },
          },
        ],
      }),
    writeSummary: () => Promise.resolve(),
  });
  assert.equal(result.skipped, false);
  assert.equal(refReads, 0);
  assert.equal(postedReviews, 1);
});

test("reconciles interactive lifecycle state before and after the current review", async (t) => {
  const { context, workspace } = await cleanWorkspace(t);
  useWorkspace(t, workspace);
  const oldSha = "a".repeat(40);
  const findingReview: ReviewLifecycleReviewRecord = {
    nodeId: "finding-review-node",
    databaseId: 22,
    author: { login: "review-action", type: "User" },
    body: `<!-- ai-pr-reviewer:v3:${oldSha}:${"d".repeat(64)} -->\n## 🔎 AI review\n\nSee the inline comments for details.`,
    commitId: oldSha,
    state: "COMMENTED",
    submittedAt: "2026-08-31T00:00:00Z",
    isMinimized: false,
  };
  const cleanReview: ReviewLifecycleReviewRecord = {
    nodeId: "clean-review-node",
    databaseId: 21,
    author: { login: "review-action", type: "User" },
    body: `<!-- ai-pr-reviewer:v3:${oldSha}:${"e".repeat(64)} -->\n## ✨ Good job!\n\nNo actionable issues found.`,
    commitId: oldSha,
    state: "APPROVED",
    submittedAt: "2026-08-31T00:00:00Z",
    isMinimized: false,
  };
  const findingThread: ReviewLifecycleThreadRecord = {
    nodeId: "finding-thread-node",
    isResolved: true,
    isOutdated: true,
    path: "review.txt",
    line: 1,
    originalLine: 1,
    reviewId: findingReview.databaseId,
    reviewNodeId: findingReview.nodeId,
    comments: [
      {
        nodeId: "finding-comment-node",
        databaseId: 220,
        reviewId: findingReview.databaseId,
        reviewNodeId: findingReview.nodeId,
        author: { login: "review-action", type: "User" },
        body: "Old finding",
        commitId: oldSha,
        createdAt: "2026-08-31T00:00:00Z",
        updatedAt: "2026-08-31T00:00:00Z",
      },
    ],
  };
  const snapshot: ReviewLifecycleSnapshot = {
    reviews: [cleanReview, findingReview],
    threads: [findingThread],
  };
  const calls: string[] = [];
  const api = {
    ...emptyConversationApi("review-action"),
    getReviewLifecycleSnapshot: () => Promise.resolve(snapshot),
    getPullRequestHeadSha: () => Promise.resolve(context.headSha),
    updateSubmittedReview: (nodeId: string, body: string) => {
      calls.push(`update:${nodeId}:${body}`);
      return Promise.resolve();
    },
    dismissSubmittedReview: (nodeId: string, message: string) => {
      calls.push(`dismiss:${nodeId}:${message}`);
      return Promise.resolve();
    },
    updateReviewComment: () => Promise.resolve(),
    resolveReviewThread: () => Promise.resolve(),
    minimizeComment: (nodeId: string) => {
      calls.push(`minimize:${nodeId}`);
      return Promise.resolve();
    },
    createReview: () => {
      calls.push("create");
      return Promise.resolve();
    },
  } as unknown as GitHubApi;
  const result = await runAction(actionReader(), [], {
    createApi: () => api,
    readEventContext: () => Promise.resolve(context),
    createWorkspace: () => Promise.reject(new Error("unexpected temporary workspace")),
    runGoals: () =>
      Promise.resolve({
        goals: [
          {
            inspection: { observedPaths: ["review.txt"], missingPaths: [] },
            prompt: "correctness",
            status: "completed",
            submission: {
              limitations: [],
              summary: "clean",
              findings: [],
            },
          },
        ],
      }),
    writeSummary: () => Promise.resolve(),
  });
  assert.equal(result.skipped, false);
  assert.deepEqual(calls, [
    `dismiss:clean-review-node:Superseded by new changes at ${context.headSha}; this automated approval is no longer current.`,
    `update:clean-review-node:${staleReviewBody(cleanReview, context.headSha)}`,
    "create",
    "minimize:finding-review-node",
  ]);
});

test("keeps lifecycle mutations disabled in summary-only mode", async (t) => {
  const { context, workspace } = await cleanWorkspace(t);
  useWorkspace(t, workspace);
  let lifecycleReads = 0;
  let lifecycleMutations = 0;
  const api = {
    ...emptyConversationApi("review-action"),
    getReviewLifecycleSnapshot: () => {
      lifecycleReads += 1;
      return Promise.resolve({ reviews: [], threads: [] });
    },
    updateSubmittedReview: () => {
      lifecycleMutations += 1;
      return Promise.resolve();
    },
    dismissSubmittedReview: () => {
      lifecycleMutations += 1;
      return Promise.resolve();
    },
    updateReviewComment: () => {
      lifecycleMutations += 1;
      return Promise.resolve();
    },
    resolveReviewThread: () => {
      lifecycleMutations += 1;
      return Promise.resolve();
    },
    minimizeComment: () => {
      lifecycleMutations += 1;
      return Promise.resolve();
    },
  } as unknown as GitHubApi;
  const result = await runAction(actionReader({ "interact-with-pr": "false" }), [], {
    createApi: () => api,
    readEventContext: () => Promise.resolve(context),
    createWorkspace: () => Promise.reject(new Error("unexpected temporary workspace")),
    runGoals: () =>
      Promise.resolve({
        goals: [
          {
            inspection: { observedPaths: ["review.txt"], missingPaths: [] },
            prompt: "correctness",
            status: "completed",
            submission: {
              limitations: [],
              summary: "clean",
              findings: [],
            },
          },
        ],
      }),
    writeSummary: () => Promise.resolve(),
  });
  assert.equal(result.skipped, false);
  assert.equal(lifecycleReads, 1);
  assert.equal(lifecycleMutations, 0);
});

test("publishes 25 inline findings and writes overflow to the run summary", async (t) => {
  const { context, workspace } = await cleanWorkspace(t);
  useWorkspace(t, workspace);
  const files = Array.from({ length: 26 }, (_, index) => ({
    path: `src/change-${String(index).padStart(2, "0")}.ts`,
    status: "modified",
    additions: 1,
    deletions: 0,
    changes: 1,
    patch: "@@ -0,0 +1 @@\n+change",
    addedLines: new Set([1]),
  }));
  let request: PullRequestReviewRequest | undefined;
  let summary = "";
  let summaryWrites = 0;
  const publicationOrder: string[] = [];
  const api = {
    ...emptyConversationApi("review-action"),
    createReview: (_context: PullRequestContext, reviewRequest: PullRequestReviewRequest) => {
      publicationOrder.push("review");
      request = reviewRequest;
      return Promise.resolve();
    },
  } as unknown as GitHubApi;

  const result = await runAction(actionReader(), [], {
    createApi: () => api,
    readEventContext: () => Promise.resolve(context),
    createWorkspace: () => Promise.reject(new Error("unexpected temporary workspace")),
    readFiles: () => Promise.resolve(files),
    runGoals: () =>
      Promise.resolve({
        goals: [
          {
            inspection: { observedPaths: files.map((file) => file.path), missingPaths: [] },
            prompt: "correctness",
            status: "completed",
            submission: {
              limitations: [],
              summary: "overflow",
              findings: files.map((file, index) => ({
                title: `Finding ${String(index).padStart(2, "0")}`,
                severity: "MODERATE" as const,
                body: `Evidence ${index}`,
                path: file.path,
                line: 1,
              })),
            },
          },
        ],
      }),
    writeSummary: (summaryContext, review, goals) => {
      publicationOrder.push("summary");
      summaryWrites += 1;
      summary = buildRunSummary(summaryContext, review, goals);
      return Promise.resolve();
    },
  });

  assert.equal(result.review?.inlineFindings.length, 25);
  assert.equal(result.review?.omittedFindings.length, 1);
  assert.equal(request?.comments.length, 25);
  assert.doesNotMatch(request?.body ?? "", /Finding 25|### Findings/u);
  assert.equal(summaryWrites, 1);
  assert.deepEqual(publicationOrder, ["summary", "review"]);
  assert.match(summary, /Finding 25/u);
});

test("a review deadline publishes completed goals as a partial review and fails the action", async (t) => {
  const { context, workspace } = await cleanWorkspace(t);
  useWorkspace(t, workspace);
  const info: string[] = [];
  t.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => {
    info.push(chunk.toString());
    return true;
  });
  const files = [
    {
      path: "src/change.ts",
      status: "modified",
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: "@@ -0,0 +1 @@\n+change",
      addedLines: new Set([1]),
    },
  ];
  let request: PullRequestReviewRequest | undefined;
  let summary = "";
  let goalDeadline: number | undefined;
  const startedAt = Date.now();
  const api = {
    ...emptyConversationApi("review-action"),
    createReview: (_context: PullRequestContext, reviewRequest: PullRequestReviewRequest) => {
      request = reviewRequest;
      return Promise.resolve();
    },
  } as unknown as GitHubApi;
  const pending = runAction(
    actionReader({
      "review-prompts": JSON.stringify([{ prompt: "correctness" }, { prompt: "security" }]),
      "review-deadline-minutes": "30",
    }),
    [],
    {
      createApi: () => api,
      readEventContext: () => Promise.resolve(context),
      createWorkspace: () => Promise.reject(new Error("unexpected temporary workspace")),
      readFiles: () => Promise.resolve(files),
      runGoals: (_context, _files, _conversation, goalConfig) => {
        goalDeadline = goalConfig.reviewDeadlineAt;
        return Promise.resolve({
          goals: [
            {
              inspection: { observedPaths: ["src/change.ts"], missingPaths: [] },
              prompt: "correctness",
              status: "completed",
              submission: {
                limitations: [],
                summary: "done",
                findings: [
                  {
                    title: "Finished goal finding",
                    severity: "MODERATE" as const,
                    body: "Evidence",
                    path: "src/change.ts",
                    line: 1,
                  },
                ],
              },
            },
            {
              inspection: { observedPaths: [], missingPaths: ["src/change.ts"] },
              prompt: "security",
              status: "failed",
              error: "Review deadline reached.",
              diagnostics: {
                submissionAttempts: 0,
                repairAttempts: 0,
                evidenceReferences: 0,
                rejectionCounts: {},
                termination: "deadline",
              },
            },
          ],
        });
      },
      writeSummary: (summaryContext, review, goals) => {
        summary = buildRunSummary(summaryContext, review, goals);
        return Promise.resolve();
      },
    },
  );

  await assert.rejects(
    pending,
    /^Error: The review was posted as a partial result because one or more goals failed or remain incomplete\.$/u,
  );
  assert.ok(goalDeadline !== undefined);
  assert.ok(goalDeadline >= startedAt + 30 * 60_000 && goalDeadline <= Date.now() + 30 * 60_000);
  assert.equal(request?.event, "COMMENT");
  assert.equal(request?.comments.length, 1);
  assert.match(request?.body ?? "", /Configured review deadline reached/u);
  assert.match(summary, /Configured review deadline reached/u);
  assert.match(
    info.join(""),
    /Review deadline: 30 min; goal sessions stop at \d{4}-\d\d-\d\dT[\d:.]+Z; wrap-up cue from \d{4}-\d\d-\d\dT[\d:.]+Z\./u,
  );
});

function verificationFixture() {
  const files = [
    {
      path: "src/change.ts",
      status: "modified",
      additions: 2,
      deletions: 0,
      changes: 2,
      patch: "@@ -0,0 +1,2 @@\n+change\n+second",
      addedLines: new Set([1, 2]),
    },
  ];
  const goals: GoalResult[] = [
    {
      inspection: { observedPaths: ["src/change.ts"], missingPaths: [] },
      prompt: "correctness",
      status: "completed",
      tokenUsage: { models: [], complete: true },
      submission: {
        limitations: [],
        summary: "done",
        findings: [
          {
            title: "Refuted defect",
            severity: "MODERATE",
            body: "Evidence",
            path: "src/change.ts",
            line: 1,
          },
        ],
      },
    },
  ];
  return { files, goals };
}

test("auto-approve with a withheld Moderate finding posts a comment and summarizes the verifier", async (t) => {
  const { context, workspace } = await cleanWorkspace(t);
  useWorkspace(t, workspace);
  const { files, goals } = verificationFixture();
  const output: string[] = [];
  t.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => {
    output.push(chunk.toString());
    return true;
  });
  let request: PullRequestReviewRequest | undefined;
  let summary = "";
  const verified: string[] = [];
  const api = {
    ...emptyConversationApi("review-action"),
    createReview: (_context: PullRequestContext, reviewRequest: PullRequestReviewRequest) => {
      request = reviewRequest;
      return Promise.resolve();
    },
  } as unknown as GitHubApi;
  const result = await runAction(
    actionReader({ "auto-approve": "true", "verify-findings": "true" }),
    [],
    {
      createApi: () => api,
      readEventContext: () => Promise.resolve(context),
      createWorkspace: () => Promise.reject(new Error("unexpected temporary workspace")),
      readFiles: () => Promise.resolve(files),
      runGoals: () => Promise.resolve({ goals }),
      runFindingVerifiers: (_context, findings) => {
        verified.push(...findings.map(({ title }) => title));
        return Promise.resolve(
          findings.map((finding) => ({
            finding,
            status: "completed" as const,
            verdict: "refuted" as const,
            confidence: "high" as const,
            rationale: "The caller rejects this input with test-ai-secret first.",
            readCitedFile: true,
            elapsedMs: 5,
            tokenUsage: {
              models: [
                {
                  model: "verifier-model",
                  inputTokens: 11,
                  outputTokens: 2,
                  cacheReadInputTokens: 0,
                  cacheCreationInputTokens: 0,
                },
              ],
              complete: true,
            },
          })),
        );
      },
      writeSummary: (summaryContext, review, summaryGoals) => {
        summary = buildRunSummary(summaryContext, review, summaryGoals);
        return Promise.resolve();
      },
    },
  );

  assert.deepEqual(verified, ["Refuted defect"]);
  assert.equal(result.review?.findings.length, 0);
  assert.equal(request?.event, "COMMENT");
  assert.deepEqual(request.comments, []);
  assert.match(
    request.body,
    /1 finding\(s\) were withheld after independent verification; see the workflow summary\./u,
  );
  assert.match(request.body, /verifier-model/u);
  assert.match(summary, /Withheld after verification · 1/u);
  assert.match(summary, /Refuted defect/u);
  assert.match(summary, /\\\[REDACTED\\\] first/u);
  assert.doesNotMatch(summary, /test-ai-secret/u);
  assert.equal(result.review?.tokenUsage.totals.inputTokens, 11);
  assert.ok(
    output.some((line) =>
      line.includes(
        "Approval withheld: verification removed a Moderate or higher finding. Withheld: 1 (MODERATE).",
      ),
    ),
  );
  assert.ok(
    output.some((line) => line.includes("action.review.verify") && line.includes('"candidates":1')),
  );
});

test("verification off starts no verifier and publishes the same review", async (t) => {
  const { context, workspace } = await cleanWorkspace(t);
  useWorkspace(t, workspace);
  const { files, goals } = verificationFixture();
  const requests: PullRequestReviewRequest[] = [];
  const summaries: string[] = [];
  const api = {
    ...emptyConversationApi("review-action"),
    createReview: (_context: PullRequestContext, reviewRequest: PullRequestReviewRequest) => {
      requests.push(reviewRequest);
      return Promise.resolve();
    },
  } as unknown as GitHubApi;
  for (const reader of [actionReader(), actionReader({ "verify-findings": "false" })])
    await runAction(reader, [], {
      createApi: () => api,
      readEventContext: () => Promise.resolve(context),
      createWorkspace: () => Promise.reject(new Error("unexpected temporary workspace")),
      readFiles: () => Promise.resolve(files),
      runGoals: () => Promise.resolve({ goals }),
      runFindingVerifiers: () => Promise.reject(new Error("verification must stay off")),
      writeSummary: (summaryContext, review, summaryGoals) => {
        summaries.push(buildRunSummary(summaryContext, review, summaryGoals));
        return Promise.resolve();
      },
    });

  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[0]?.comments.length, 1);
  assert.doesNotMatch(requests[0]?.body ?? "", /withheld/u);
  assert.equal(summaries[0], summaries[1]);
  assert.doesNotMatch(summaries[0] ?? "", /Withheld after verification/u);
});
