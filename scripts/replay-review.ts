import { execFile } from "node:child_process";
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { z } from "zod";

import { aggregateReview } from "../src/lib/aggregate.js";
import { prepareContextFiles } from "../src/lib/context-files.js";
import { readGitMergeBase } from "../src/lib/git-changed-files.js";
import { readPullRequestFilesFromCheckout } from "../src/lib/github-api.js";
import { readUrl, REVIEW_INPUT_LIMITS, reviewSecretCandidates } from "../src/lib/input.js";
import {
  mapConversationBodies,
  type ReviewConversationSnapshot,
} from "../src/lib/review-context.js";
import { redact, redactDiscovery, redactGoalResults } from "../src/lib/redaction.js";
import { emptyReviewBriefing } from "../src/lib/review-evidence.js";
import type {
  GoalResult,
  PullRequestContext,
  ReviewBriefing,
  ReviewConfig,
  ReviewGoalsResult,
  ReviewVerificationOutcome,
  DiscoveryResult,
} from "../src/lib/types.js";
import { runReviewGoals } from "../src/runtime/agent.js";
import {
  runFindingVerifiers,
  verifyReviewFindings,
  withholdsFinding,
} from "../src/runtime/finding-verification.js";
import { isWithinRepository } from "../src/runtime/agent-review-tools.js";

const execFileAsync = promisify(execFile);
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;
function replayUrlSchema(requireHttps = false) {
  return z.string().transform((value, context) => {
    try {
      readUrl(value, "URL", requireHttps);
      // Retain recorded spellings for redaction until the effective configuration is normalized.
      return value.trim();
    } catch (error) {
      context.addIssue({ code: "custom", message: (error as Error).message });
      return z.NEVER;
    }
  });
}
const httpUrlSchema = replayUrlSchema();
const mcpUrlSchema = replayUrlSchema(true);

const contextSchema = z
  .object({
    repository: z.string().min(1),
    owner: z.string().min(1),
    name: z.string().min(1),
    number: z.number().int().positive(),
    headSha: z.string().regex(SHA_PATTERN),
    baseSha: z.string().regex(SHA_PATTERN),
    baseRef: z.string().min(1),
    changedFiles: z.number().int().nonnegative().optional(),
    title: z.string(),
    body: z.string().optional(),
    htmlUrl: z.url(),
  })
  .strict();

const goalSchema = z
  .object({
    prompt: z.string().trim().min(1).max(REVIEW_INPUT_LIMITS.maxPromptLength),
    files: z
      .array(
        z
          .string()
          .min(1)
          .max(REVIEW_INPUT_LIMITS.maxContextFilePathLength)
          .refine((path) => isAbsolute(path) && normalize(path) === path),
      )
      .max(REVIEW_INPUT_LIMITS.maxContextFilesPerPrompt)
      .superRefine((files, context) => {
        if (new Set(files).size !== files.length)
          context.addIssue({ code: "custom", message: "Goal files must not contain duplicates." });
      })
      .default([]),
  })
  .strict();

const mcpToolSchema = z
  .object({
    name: z.string().trim().min(1).max(REVIEW_INPUT_LIMITS.maxMcpToolNameLength),
    permission_policy: z.enum(["always_allow", "always_ask", "always_deny"]).optional(),
    org_max_permission: z.enum(["allow", "ask", "blocked"]).optional(),
  })
  .strict();

const mcpServerSchema = z
  .object({
    type: z.literal("http"),
    url: mcpUrlSchema,
    headers: z
      .record(
        z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/u),
        z.string().trim().min(1).max(4_096),
      )
      .refine(
        (headers) => Object.keys(headers).length <= REVIEW_INPUT_LIMITS.maxMcpHeaders,
        `At most ${REVIEW_INPUT_LIMITS.maxMcpHeaders} MCP headers are supported.`,
      )
      .optional(),
    tools: z.array(mcpToolSchema).max(REVIEW_INPUT_LIMITS.maxMcpToolPolicies).optional(),
    timeout: z
      .number()
      .int()
      .min(REVIEW_INPUT_LIMITS.minMcpTimeout)
      .max(REVIEW_INPUT_LIMITS.maxMcpTimeout)
      .optional(),
    alwaysLoad: z.boolean().optional(),
  })
  .strict();

const pricingSchema = z
  .object({
    currency: z.string().min(1).max(REVIEW_INPUT_LIMITS.maxCurrencyLength),
    models: z
      .record(
        z
          .string()
          .min(1)
          .max(REVIEW_INPUT_LIMITS.maxModelNameLength)
          .refine((model) => model.trim().length > 0),
        z
          .object({
            input: z.number().nonnegative(),
            output: z.number().nonnegative(),
            cacheHit: z.number().nonnegative(),
            cacheCreation: z.number().nonnegative(),
          })
          .strict(),
      )
      .refine(
        (models) =>
          Object.keys(models).length > 0 &&
          Object.keys(models).length <= REVIEW_INPUT_LIMITS.maxPricedModels,
        `Model pricing supports 1 to ${REVIEW_INPUT_LIMITS.maxPricedModels} models.`,
      ),
  })
  .strict();

const caseSchema = z
  .object({
    version: z.literal(1),
    caseId: z.string().trim().min(1).max(200),
    labels: z.unknown().optional(),
    context: contextSchema,
    config: z
      .object({
        executor: z.enum(["claude", "codex"]).default("claude"),
        aiBaseUrl: httpUrlSchema.optional(),
        model: z.string().trim().min(1),
        effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
        systemPrompt: z.string().trim().optional(),
        modelPricing: pricingSchema.optional(),
        reviewPrompts: z.array(goalSchema).min(1).max(REVIEW_INPUT_LIMITS.maxPrompts),
        parallelCount: z
          .number()
          .int()
          .min(REVIEW_INPUT_LIMITS.minParallelCount)
          .max(REVIEW_INPUT_LIMITS.maxParallelCount)
          .default(5),
        maxTurns: z
          .number()
          .int()
          .min(REVIEW_INPUT_LIMITS.minMaxTurns)
          .max(REVIEW_INPUT_LIMITS.maxMaxTurns)
          .default(50),
        autoApprove: z.boolean().default(false),
        interactWithPullRequest: z.boolean().default(true),
        verifyFindings: z.boolean().default(false),
        mcpServers: z
          .record(
            z
              .string()
              .max(REVIEW_INPUT_LIMITS.maxMcpServerNameLength)
              .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u)
              .refine((name) => name !== "review_output", {
                message: "review_output is reserved for the internal review output tool.",
              }),
            mcpServerSchema,
          )
          .refine(
            (servers) => Object.keys(servers).length <= REVIEW_INPUT_LIMITS.maxMcpServers,
            `At most ${REVIEW_INPUT_LIMITS.maxMcpServers} MCP servers are supported.`,
          )
          .default({}),
      })
      .strict(),
    conversation: z
      .object({ digest: z.string().min(1), entries: z.array(z.unknown()) })
      .strict()
      .optional(),
    briefing: z
      .object({
        linkedIssues: z
          .array(
            z.object({
              number: z.number().int().positive(),
              title: z.string(),
              state: z.string(),
              body: z.string(),
              htmlUrl: z.url(),
            }),
          )
          .default([]),
        linkedIssueReferencesTruncated: z.boolean().default(false),
        unavailableLinkedIssues: z
          .array(z.object({ number: z.number().int().positive(), status: z.literal(403) }).strict())
          .max(20)
          .optional(),
      })
      .strict()
      .optional(),
  })
  .superRefine((input, context) => {
    const uniqueFiles = new Set(input.config.reviewPrompts.flatMap((goal) => goal.files));
    if (uniqueFiles.size > REVIEW_INPUT_LIMITS.maxContextFilesPerRun)
      context.addIssue({
        code: "custom",
        message: `At most ${REVIEW_INPUT_LIMITS.maxContextFilesPerRun} unique context files are supported.`,
        path: ["config", "reviewPrompts"],
      });
  })
  .strict();

export type ReplayCase = z.infer<typeof caseSchema>;

function pullRequestContext(context: ReplayCase["context"]): PullRequestContext {
  return {
    repository: context.repository,
    owner: context.owner,
    name: context.name,
    number: context.number,
    headSha: context.headSha,
    baseSha: context.baseSha,
    baseRef: context.baseRef,
    ...(context.changedFiles === undefined ? {} : { changedFiles: context.changedFiles }),
    title: context.title,
    ...(context.body === undefined ? {} : { body: context.body }),
    htmlUrl: context.htmlUrl,
  };
}

export interface ReplayOutput {
  readonly version: 2;
  readonly caseId: string;
  readonly labels?: unknown;
  readonly repository: string;
  readonly pullRequest: number;
  readonly baseSha: string;
  readonly mergeBaseSha: string;
  readonly headSha: string;
  readonly partial: boolean;
  readonly allGoalsFailed: boolean;
  readonly findings: unknown;
  readonly goals: readonly Omit<GoalResult, "prompt">[];
  readonly discovery?: DiscoveryResult;
  readonly verification?: readonly {
    readonly path?: string;
    readonly line?: number;
    readonly title: string;
    readonly verdict?: string;
    readonly confidence?: string;
    readonly withheld: boolean;
  }[];
}

export type ReplayRunner = typeof runReviewGoals;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

async function git(cwd: string, args: readonly string[]): Promise<string> {
  try {
    const result = await execFileAsync("git", [...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    return result.stdout;
  } catch (error) {
    throw new Error(`Replay Git ${args[0] ?? "command"} failed: ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

async function verifyCheckout(cwd: string, context: PullRequestContext): Promise<string> {
  const root = await realpath(cwd);
  const topLevel = await realpath((await git(root, ["rev-parse", "--show-toplevel"])).trim());
  if (topLevel !== root) throw new Error("Replay checkout must be the repository root.");
  const status = await git(root, [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--ignored=matching",
  ]);
  if (status.trim().length > 0)
    throw new Error("Replay checkout must be pristine, including ignored files.");
  const headSha = (await git(root, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (headSha.toLowerCase() !== context.headSha.toLowerCase()) {
    throw new Error(`Replay checkout HEAD ${headSha} does not match case head ${context.headSha}.`);
  }
  const baseSha = (
    await git(root, ["rev-parse", "--verify", `${context.baseSha}^{commit}`])
  ).trim();
  if (baseSha.toLowerCase() !== context.baseSha.toLowerCase()) {
    throw new Error("Replay case base SHA does not resolve to the recorded commit.");
  }
  const mergeBaseSha = await readGitMergeBase(root, context.baseSha, context.headSha);
  return mergeBaseSha;
}

function replayMcpServers(servers: ReplayCase["config"]["mcpServers"]): ReviewConfig["mcpServers"] {
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => [
      name,
      {
        type: server.type,
        url: readUrl(server.url, `mcp-servers.${name}.url`, true),
        ...(server.headers === undefined ? {} : { headers: server.headers }),
        ...(server.tools === undefined
          ? {}
          : {
              tools: server.tools.map((toolPolicy) => ({
                name: toolPolicy.name,
                ...(toolPolicy.permission_policy === undefined
                  ? {}
                  : { permission_policy: toolPolicy.permission_policy }),
                ...(toolPolicy.org_max_permission === undefined
                  ? {}
                  : { org_max_permission: toolPolicy.org_max_permission }),
              })),
            }),
        ...(server.timeout === undefined ? {} : { timeout: server.timeout }),
        ...(server.alwaysLoad === undefined ? {} : { alwaysLoad: server.alwaysLoad }),
      },
    ]),
  );
}

function replayConfig(input: ReplayCase["config"]): {
  readonly config: ReviewConfig;
  readonly originalEndpoints: readonly string[];
} {
  const aiSecret =
    process.env.AI_PR_REVIEWER_SECRET ??
    (input.executor === "claude" ? process.env.ANTHROPIC_API_KEY : undefined);
  if (aiSecret === undefined || aiSecret.length === 0) {
    throw new Error(
      input.executor === "codex"
        ? "Set AI_PR_REVIEWER_SECRET before running a Codex replay."
        : "Set AI_PR_REVIEWER_SECRET or ANTHROPIC_API_KEY before running a replay.",
    );
  }
  const aiBaseUrl =
    input.aiBaseUrl ??
    process.env.AI_PR_REVIEWER_BASE_URL ??
    (input.executor === "claude" ? "https://api.anthropic.com" : undefined);
  if (aiBaseUrl === undefined) throw new Error("Codex replay requires an explicit proxy base URL.");
  const config: ReviewConfig = {
    executor: input.executor,
    githubToken: "",
    aiBaseUrl: readUrl(
      aiBaseUrl,
      input.aiBaseUrl !== undefined ? "config.aiBaseUrl" : "AI_PR_REVIEWER_BASE_URL",
    ),
    aiSecret,
    model: input.model,
    ...(input.effort === undefined ? {} : { effort: input.effort }),
    ...(input.systemPrompt === undefined || input.systemPrompt.length === 0
      ? {}
      : { systemPrompt: input.systemPrompt }),
    ...(input.modelPricing === undefined ? {} : { modelPricing: input.modelPricing }),
    reviewPrompts: input.reviewPrompts,
    parallelCount: input.parallelCount,
    maxTurns: input.maxTurns,
    autoApprove: input.autoApprove,
    interactWithPullRequest: input.interactWithPullRequest,
    mcpServers: replayMcpServers(input.mcpServers),
    ...(input.verifyFindings ? { verifyFindings: true } : {}),
  };
  return {
    config,
    originalEndpoints: [
      aiBaseUrl.trim(),
      ...Object.values(input.mcpServers).map((server) => server.url),
    ],
  };
}

function redactJson(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return redact(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactJson(item, secrets));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [redact(key, secrets), redactJson(item, secrets)]),
  );
}

export async function replayCase(
  input: ReplayCase,
  checkout: string,
  runner: ReplayRunner = runReviewGoals,
  verifiers: typeof runFindingVerifiers = runFindingVerifiers,
): Promise<ReplayOutput> {
  const context = pullRequestContext(input.context);
  const mergeBaseSha = await verifyCheckout(checkout, context);
  const root = await realpath(checkout);
  const { config, originalEndpoints } = replayConfig(input.config);
  const secrets = reviewSecretCandidates(config, originalEndpoints);
  const files = await readPullRequestFilesFromCheckout(context, root);
  const contextFiles = await prepareContextFiles(config.reviewPrompts, root);
  let run: ReviewGoalsResult;
  try {
    const redactedContext: PullRequestContext = {
      ...context,
      title: redact(context.title, secrets),
      ...(context.body === undefined ? {} : { body: redact(context.body, secrets) }),
    };
    const conversation = (input.conversation ?? {
      digest: "empty",
      entries: [],
    }) as ReviewConversationSnapshot;
    const redactedConversation = mapConversationBodies(conversation, (body) =>
      redact(body, secrets),
    );
    const briefing = { ...emptyReviewBriefing(), ...input.briefing };
    const redactedBriefing: ReviewBriefing = {
      linkedIssueReferencesTruncated: briefing.linkedIssueReferencesTruncated,
      ...(briefing.unavailableLinkedIssues === undefined
        ? {}
        : { unavailableLinkedIssues: briefing.unavailableLinkedIssues }),
      linkedIssues: briefing.linkedIssues.map((issue) => ({
        ...issue,
        title: redact(issue.title, secrets),
        body: redact(issue.body, secrets),
      })),
    };
    run = await runner(
      redactedContext,
      files,
      redactedConversation,
      config,
      contextFiles.filesByGoal,
      root,
      undefined,
      undefined,
      redactedBriefing,
    );
  } finally {
    await contextFiles.cleanup();
  }
  const rawGoals = run.goals;
  const discovery = redactDiscovery(run.discovery, secrets);
  const goals = redactGoalResults(rawGoals, secrets);
  const aggregate = (verification?: ReviewVerificationOutcome) =>
    aggregateReview(context, config, files, goals, {
      coverageGoals: rawGoals,
      coverageDisplayPath: (path) => redact(path, secrets),
      ...(discovery === undefined ? {} : { discovery }),
      ...(verification === undefined ? {} : { verification }),
    });
  const { review, verification } = await verifyReviewFindings({
    context,
    config,
    review: aggregate(),
    aggregate,
    secrets,
    cwd: root,
    runVerifiers: verifiers,
  });
  return {
    version: 2,
    ...(discovery === undefined ? {} : { discovery }),
    caseId: redact(input.caseId, secrets),
    ...(input.labels === undefined ? {} : { labels: redactJson(input.labels, secrets) }),
    repository: redact(context.repository, secrets),
    pullRequest: context.number,
    baseSha: redact(context.baseSha, secrets),
    mergeBaseSha: redact(mergeBaseSha, secrets),
    headSha: redact(context.headSha, secrets),
    partial: review.partial,
    allGoalsFailed: review.allGoalsFailed,
    findings: redactJson(review.findings, secrets),
    ...(config.verifyFindings === true
      ? {
          verification: redactJson(
            verification.map((result) => ({
              ...(result.finding.path === undefined ? {} : { path: result.finding.path }),
              ...(result.finding.line === undefined ? {} : { line: result.finding.line }),
              title: result.finding.title,
              ...(result.verdict === undefined ? {} : { verdict: result.verdict }),
              ...(result.confidence === undefined ? {} : { confidence: result.confidence }),
              withheld: withholdsFinding(result),
            })),
            secrets,
          ) as NonNullable<ReplayOutput["verification"]>,
        }
      : {}),
    goals: redactJson(
      goals.map((goal) =>
        Object.fromEntries(Object.entries(goal).filter(([key]) => key !== "prompt")),
      ),
      secrets,
    ) as readonly Omit<GoalResult, "prompt">[],
  };
}

export function serializeReplayOutput(output: ReplayOutput): string {
  return `${JSON.stringify(output, null, 2)}\n`;
}

export async function validateReplayOutputPath(
  outputPath: string,
  checkout: string,
): Promise<string> {
  const root = await realpath(checkout);
  const absolute = resolve(outputPath);
  const parent = await realpath(dirname(absolute));
  const target = join(parent, basename(absolute));
  if (isWithinRepository(root, target)) {
    throw new Error("Replay output must be outside the checkout.");
  }
  let exists = false;
  try {
    await lstat(target);
    exists = true;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  if (exists) throw new Error("Replay output path already exists.");
  return target;
}

export async function writeReplayOutput(
  output: ReplayOutput,
  outputPath: string,
  checkout: string,
): Promise<void> {
  const target = await validateReplayOutputPath(outputPath, checkout);
  await writeFile(target, serializeReplayOutput(output), {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
}

export function parseReplayCase(value: unknown): ReplayCase {
  return caseSchema.parse(value);
}

function argumentValue(args: readonly string[], name: string): string {
  const index = args.indexOf(name);
  const value = index < 0 ? undefined : args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(
      `Usage: npm run replay:review -- --case <json> --checkout <repo> --output <json>`,
    );
  }
  return value;
}

export async function runReplayCli(args = process.argv.slice(2)): Promise<void> {
  const casePath = resolve(argumentValue(args, "--case"));
  const checkout = resolve(argumentValue(args, "--checkout"));
  const outputPath = resolve(argumentValue(args, "--output"));
  const input = parseReplayCase(JSON.parse(await readFile(casePath, "utf8")) as unknown);
  await validateReplayOutputPath(outputPath, checkout);
  const output = await replayCase(input, checkout);
  await writeReplayOutput(output, outputPath, checkout);
  process.stdout.write(`Redacted replay result written outside the checkout: ${outputPath}\n`);
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  await runReplayCli();
}
