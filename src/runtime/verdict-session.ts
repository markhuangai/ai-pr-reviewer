import { resolve } from "node:path";

import {
  createSdkMcpServer,
  type query as sdkQuery,
  type HookCallback,
  type McpServerConfig,
  type Options,
  type SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { throwIfAborted } from "../lib/bootstrap/cancellation.js";
import { reviewSecretCandidates } from "../lib/input.js";
import type { PullRequestContext, ReviewConfig, ReviewModelUsage } from "../lib/types.js";
import {
  errorMessage,
  isRecord,
  modelUsageSnapshot,
  writeNamedSessionLifecycleLog,
} from "./agent-logging.js";
import { jsonToolResult, repositoryReadHook } from "./agent-review-tools.js";
import { safeAgentEnvironment } from "./agent-session.js";
import { createRepositoryDiscoveryTools } from "./repository-discovery-tools.js";
import { RepositorySnapshot } from "./repository-snapshot.js";
import { toolResponseDocument } from "./review-assessment.js";
import { ReviewQueryReaderStore } from "./review-context-tools.js";
import { createReviewSession } from "./review-session.js";
import { tool, toClaudeTool } from "./review-tool.js";
import { SDK_SESSION_STALL_MS, type ProviderFailure } from "./session-recovery.js";
import { SessionRunner, makeUserMessage } from "./session-runner.js";
import { modelUsageSince } from "./shared-discovery.js";

export type VerdictQuery = typeof sdkQuery;

export interface VerdictSessionSpec<Schema extends z.ZodObject> {
  readonly label: string;
  readonly context: PullRequestContext;
  readonly config: ReviewConfig;
  readonly cwd: string;
  readonly queryAgent: VerdictQuery;
  readonly abortController: AbortController | undefined;
  readonly outputServerName: string;
  readonly outputToolName: string;
  readonly outputToolDescription: string;
  readonly serverInstructions: string;
  readonly subject: string;
  readonly activity: string;
  readonly schema: Schema;
  readonly acceptanceRejection: (
    verdict: z.infer<Schema>,
    readCitedFile: boolean,
  ) => string | undefined;
  readonly targetPath: string;
  readonly systemPrompt: string;
  readonly prompt: string;
  readonly repairPrompt: (attempt: number) => string;
  readonly maxRepairAttempts: number;
  readonly missingVerdict: string;
  readonly deadline: { readonly milliseconds: number; readonly error: string };
}

export interface VerdictSessionResult<Verdict> {
  readonly status: "completed" | "failed";
  readonly verdict?: Verdict;
  readonly error?: string;
  readonly readCitedFile: boolean;
  readonly modelUsage: readonly ReviewModelUsage[];
  readonly modelUsageComplete: boolean;
}

export function verdictReadEvidenceHook(
  outputServerName: string,
  targetPath: string,
  evidence: { read: boolean },
): HookCallback {
  return (input) => {
    if (input.hook_event_name !== "PostToolUse") {
      return Promise.resolve({ continue: true });
    }
    if (input.tool_name === `mcp__${outputServerName}__read_repository_file`) {
      const document = toolResponseDocument(input.tool_response);
      if (
        document?.kind === "text" &&
        document.revision === "head" &&
        typeof document.path === "string" &&
        resolve(input.cwd, document.path) === resolve(input.cwd, targetPath) &&
        !(isRecord(input.tool_response) && input.tool_response.isError === true)
      )
        evidence.read = true;
      return Promise.resolve({ continue: true });
    }
    if (input.tool_name !== "Read") return Promise.resolve({ continue: true });
    const toolInput = isRecord(input.tool_input) ? input.tool_input : undefined;
    const filePath = toolInput?.file_path;
    if (
      typeof filePath === "string" &&
      resolve(input.cwd, filePath) === resolve(input.cwd, targetPath)
    ) {
      evidence.read = true;
    }
    return Promise.resolve({ continue: true });
  };
}

export function verdictSessionOptions(
  config: ReviewConfig,
  cwd: string,
  abortController: AbortController | undefined,
  outputServerName: string,
  outputToolName: string,
  outputServer: McpServerConfig,
  systemPrompt: string,
  readEvidenceHook?: HookCallback,
): Options {
  return {
    cwd,
    ...(abortController === undefined ? {} : { abortController }),
    env: safeAgentEnvironment(config, cwd),
    model: config.model,
    ...(config.effort === undefined ? {} : { effort: config.effort }),
    maxTurns: config.maxTurns,
    tools: ["Read", "Glob", "Grep"],
    allowedTools: ["Read", "Glob", "Grep", `mcp__${outputServerName}__${outputToolName}`],
    disallowedTools: [
      "Bash",
      "Edit",
      "Write",
      "NotebookEdit",
      "WebFetch",
      "WebSearch",
      "Task",
      "Agent",
      "TodoWrite",
      "AskUserQuestion",
      "Skill",
    ],
    permissionMode: "dontAsk",
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: { [outputServerName]: outputServer },
    hooks: {
      PreToolUse: [{ matcher: "^(Read|Glob|Grep)$", hooks: [repositoryReadHook] }],
      ...(readEvidenceHook === undefined
        ? {}
        : {
            PostToolUse: [
              {
                matcher: `^(Read|mcp__${outputServerName}__read_repository_file)$`,
                hooks: [readEvidenceHook],
              },
            ],
          }),
    },
    persistSession: false,
    settings: { autoCompactEnabled: true, precomputeCompactionEnabled: true },
    systemPrompt,
  };
}

export async function runVerdictSession<Schema extends z.ZodObject>(
  spec: VerdictSessionSpec<Schema>,
): Promise<VerdictSessionResult<z.infer<Schema>>> {
  type Verdict = z.infer<Schema>;
  const { config, context, cwd, outputServerName } = spec;
  const parentSignal = spec.abortController?.signal;
  throwIfAborted(parentSignal);
  const deadlineController = new AbortController();
  const signal = deadlineController.signal;
  const deadlineError = new Error(spec.deadline.error);
  let verdict: Verdict | undefined;
  const readEvidence = { read: false };
  let modelUsage: readonly ReviewModelUsage[] = [];
  let modelUsageComplete = false;
  const logSecrets = reviewSecretCandidates(config);
  const outputTool = tool(
    spec.outputToolName,
    spec.outputToolDescription,
    spec.schema.shape,
    (input): Promise<CallToolResult> => {
      throwIfAborted(signal);
      if (verdict !== undefined) {
        return Promise.resolve({
          content: [
            {
              type: "text",
              text: `${spec.subject} submission rejected. A verdict was already accepted.`,
            },
          ],
        });
      }
      if (!isRecord(input)) {
        return Promise.resolve({
          content: [
            { type: "text", text: `${spec.subject} submission rejected. Input must be an object.` },
          ],
          isError: true,
        });
      }
      const parsed = spec.schema.safeParse(input);
      if (!parsed.success) {
        return Promise.resolve({
          content: [
            { type: "text", text: `${spec.subject} submission rejected. The verdict was invalid.` },
          ],
          isError: true,
        });
      }
      const rejection = spec.acceptanceRejection(parsed.data, readEvidence.read);
      if (rejection !== undefined) {
        return Promise.resolve({ content: [{ type: "text", text: rejection }], isError: true });
      }
      verdict = parsed.data;
      runner.acceptOutput();
      return Promise.resolve({
        content: [{ type: "text", text: `${spec.subject} accepted.` }],
      });
    },
    { alwaysLoad: true },
  );
  const snapshot =
    config.executor === "codex"
      ? new RepositorySnapshot(cwd, context.baseSha, context.headSha, context.baseSha, [], signal)
      : undefined;
  const readers = new ReviewQueryReaderStore(() => undefined, signal);
  const repositoryTools =
    snapshot === undefined
      ? []
      : [
          tool(
            "read_repository_file",
            "Read one exact tracked text file at the immutable current head; continue with its cursor when done=false.",
            {
              path: z.string().min(1).max(4_096),
              cursor: z.string().min(1).max(100).optional(),
            },
            async ({ path, cursor }) => {
              throwIfAborted(signal);
              if (cursor !== undefined)
                return readers.readPage(cursor, "repository_file", { revision: "head", path });
              const file = await snapshot.file("head", path);
              if (file.source === undefined) return jsonToolResult(file);
              const query = readers.createSource(file.source, "repository_file", {
                revision: "head",
                path,
                kind: file.kind,
                headSha: context.headSha,
              });
              return readers.readPage(query.cursor, "repository_file", { revision: "head", path });
            },
            { alwaysLoad: true },
          ),
          ...createRepositoryDiscoveryTools({ snapshot, readers, isActive: () => true, signal }),
        ];
  const sessionTools = [outputTool, ...repositoryTools];
  const outputServer = createSdkMcpServer({
    name: outputServerName,
    version: "1.0.0",
    instructions: spec.serverInstructions,
    tools: sessionTools.map(toClaudeTool),
    alwaysLoad: true,
  });
  let repairAttempts = 0;
  let sessionId: string | undefined;
  let activeGoalReason: string | undefined;
  let activeGoal = false;
  let cleanupFailure: string | undefined;
  const writeMonitorEvent = (event: string, details: Readonly<Record<string, unknown>>): void => {
    try {
      writeNamedSessionLifecycleLog(spec.label, event, details, logSecrets);
    } catch {
      // Diagnostic logging must not change a verifier result.
    }
  };
  const runner: SessionRunner = new SessionRunner({
    signal: parentSignal,
    streamEnded: "The verifier session ended before returning a result.",
    write: writeMonitorEvent,
    deadline: {
      controller: deadlineController,
      milliseconds: spec.deadline.milliseconds,
      reason: deadlineError,
    },
    watchdog: {
      kind: "resolution",
      snapshot: () => ({
        phase: runner.phase,
        verdict_accepted: verdict !== undefined,
        awaiting_interrupted_turn_boundary: runner.awaitingInterruptedTurn,
        session_id: sessionId,
        active_goal: activeGoal,
        ...(activeGoalReason === undefined ? {} : { active_goal_reason: activeGoalReason }),
        repair_attempts: repairAttempts,
      }),
    },
  });
  const result = (
    status: "completed" | "failed",
    fields: { verdict?: Verdict; error?: string },
  ): VerdictSessionResult<Verdict> => ({
    status,
    ...fields,
    readCitedFile: readEvidence.read,
    modelUsage,
    modelUsageComplete: modelUsageComplete && status === "completed",
  });
  const failProvider = (failure: ProviderFailure, subtype: SDKResultMessage["subtype"]): never => {
    runner.phase = "provider-error";
    writeMonitorEvent("provider-error", {
      result_subtype: subtype,
      category: failure.category,
      error_status: failure.status,
      retryable: failure.retryable,
      verdict_accepted: verdict !== undefined,
    });
    throw new Error(failure.message);
  };
  const finalizeVerdict = async (
    accepted: Verdict,
    terminal?: SDKResultMessage,
  ): Promise<VerdictSessionResult<Verdict>> => {
    await runner.close();
    throwIfAborted(signal);
    const failure = runner.acceptedProviderFailure;
    if (failure !== undefined) failProvider(failure.failure, failure.subtype);
    writeMonitorEvent("verdict-finalized", {
      recovery: runner.recoveryCount,
      terminal_sdk_result: terminal !== undefined,
      terminal_sdk_result_subtype: terminal?.subtype,
    });
    return result("completed", { verdict: accepted });
  };
  try {
    runner.start(
      (prompt) =>
        createReviewSession(spec.queryAgent, {
          config,
          cwd,
          tools: sessionTools,
          outputServerName,
          isAccepted: () => verdict !== undefined,
          ...(snapshot === undefined
            ? {}
            : {
                cleanup: async () => {
                  await Promise.all([...readers.cleanupOperations(), snapshot.cleanup()]);
                },
              }),
          prompt,
          options: verdictSessionOptions(
            config,
            cwd,
            deadlineController,
            outputServerName,
            spec.outputToolName,
            outputServer,
            spec.systemPrompt,
            verdictReadEvidenceHook(outputServerName, spec.targetPath, readEvidence),
          ),
        }),
      (message, failure) => {
        if (message.type === "system" && message.subtype === "init") sessionId = message.session_id;
        if (message.type === "result") {
          const latest = modelUsageSnapshot(message.modelUsage);
          modelUsageComplete = modelUsageSince(latest, modelUsage) !== undefined;
          if (latest !== undefined && modelUsageComplete) modelUsage = latest;
          if (failure !== undefined) modelUsageComplete = false;
        }
        if (message.type !== "active_goal") return;
        activeGoal = message.value !== null;
        activeGoalReason = message.value?.last_reason;
        writeMonitorEvent(activeGoal ? "goal-iteration" : "goal-cleared", {
          active_goal: activeGoal,
          ...(activeGoalReason === undefined ? {} : { active_goal_reason: activeGoalReason }),
          ...(message.value === null ? {} : { iterations: message.value.iterations }),
        });
        return undefined;
      },
    );
    throwIfAborted(signal);
    runner.prompts.push(makeUserMessage(spec.prompt));
    runner.phase = "waiting-for-turn-result";
    for (;;) {
      const outcome = await runner.waitForTurn();
      if (outcome.kind === "recovery-failed") throw new Error(outcome.reason);
      if (outcome.kind === "accepted-after-grace") {
        if (verdict === undefined) throw new Error("The accepted verifier verdict is unavailable.");
        return await finalizeVerdict(verdict);
      }
      const { result: terminal, providerFailure, interrupted } = outcome;
      if (providerFailure !== undefined) failProvider(providerFailure, terminal.subtype);
      if (interrupted) {
        writeMonitorEvent("interrupted-turn-boundary", {
          recovery: runner.recoveryCount,
          result_subtype: terminal.subtype,
          verdict_accepted: verdict !== undefined,
        });
        if (verdict !== undefined) {
          runner.phase = "finalizing-interrupted-verdict";
          return await finalizeVerdict(verdict, terminal);
        }
        runner.phase = "waiting-for-continuation-result";
        runner.prompts.push(
          makeUserMessage(
            `The previous turn was interrupted after ${SDK_SESSION_STALL_MS} ms without an SDK message. Continue the same ${spec.activity} from the current session state. Re-read evidence only when needed, then submit exactly once through the required output tool.`,
          ),
        );
        writeMonitorEvent("continuation-queued", {
          recovery: runner.recoveryCount,
          interrupted_result_subtype: terminal.subtype,
          repair_attempts: repairAttempts,
        });
        continue;
      }
      if (
        terminal.subtype !== "success" &&
        !(
          config.executor === "codex" &&
          terminal.subtype === "error_max_turns" &&
          verdict !== undefined
        )
      ) {
        const executor = config.executor === "codex" ? "Codex" : "Claude";
        throw new Error(terminal.errors.join("; ") || `${executor} returned ${terminal.subtype}.`);
      }
      if (verdict !== undefined) return await finalizeVerdict(verdict, terminal);
      if (repairAttempts >= spec.maxRepairAttempts) throw new Error(spec.missingVerdict);
      repairAttempts += 1;
      runner.phase = "waiting-for-repair-result";
      runner.prompts.push(makeUserMessage(spec.repairPrompt(repairAttempts)));
    }
  } catch (error) {
    try {
      await runner.close();
    } catch (cleanupError) {
      if (cleanupError !== error) cleanupFailure = errorMessage(cleanupError);
    }
    throwIfAborted(parentSignal);
    let failure = runner.readerFailure?.message ?? errorMessage(error);
    if (signal.aborted) {
      runner.phase = "deadline";
      verdict = undefined;
      failure = deadlineError.message;
    } else if (cleanupFailure !== undefined) {
      failure += `; session cleanup failed: ${cleanupFailure}`;
    }
    writeMonitorEvent("failure", {
      phase: runner.phase,
      error: failure,
      session_id: sessionId,
    });
    return result("failed", { error: failure });
  } finally {
    runner.dispose();
    writeMonitorEvent("cleanup", {
      outcome: runner.closed ? "success" : "failed",
      ...(runner.phase === "deadline" && cleanupFailure !== undefined
        ? { session_id: sessionId, error: cleanupFailure }
        : {}),
    });
    writeMonitorEvent("end", {
      phase: runner.phase,
      session_id: sessionId,
      verdict_accepted: verdict !== undefined,
      repair_attempts: repairAttempts,
      stall_recoveries: runner.recoveryCount,
    });
  }
}
