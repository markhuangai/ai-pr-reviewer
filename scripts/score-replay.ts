import { lstat, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { z } from "zod";

import type { ReplayOutput } from "./replay-review.js";

export const LABEL_SCHEMA = "ai-pr-reviewer.labels.v1";
export const SCORE_SCHEMA = "ai-pr-reviewer.replay-score.v1";
export const LINE_TOLERANCE = 2;
const USAGE = "Usage: npm run replay:score -- --results <file-or-directory>... --output <json>";

const labelSchema = z
  .object({
    schema: z.literal(LABEL_SCHEMA),
    findings: z
      .array(
        z
          .object({
            id: z.string().min(1),
            path: z.string().min(1),
            line: z.number().int().positive(),
            endLine: z.number().int().positive().optional(),
            verdict: z.enum(["valid", "false_positive", "not_actionable"]),
            source: z.string().max(500).optional(),
          })
          .strict()
          .refine((label) => label.endLine === undefined || label.endLine >= label.line, {
            message: "endLine must be at least line.",
            path: ["endLine"],
          }),
      )
      .max(500),
  })
  .strict()
  .superRefine((labels, context) => {
    const seen = new Set<string>();
    labels.findings.forEach((label, index) => {
      if (seen.has(label.id))
        context.addIssue({
          code: "custom",
          message: `Duplicate label id ${JSON.stringify(label.id)}.`,
          path: ["findings", index, "id"],
        });
      seen.add(label.id);
    });
  });

const replayFindingSchema = z.object({
  title: z.string(),
  severity: z.string(),
  path: z.string().optional(),
  line: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
});

const replayOutputSchema = z.object({
  version: z.literal(2),
  caseId: z.string(),
  labels: z.unknown().optional(),
  partial: z.boolean(),
  allGoalsFailed: z.boolean(),
  findings: z.array(replayFindingSchema),
});

type Label = z.infer<typeof labelSchema>["findings"][number];
type ReplayFinding = z.infer<typeof replayFindingSchema>;
type ScoredReplay = Pick<
  ReplayOutput,
  "version" | "caseId" | "labels" | "partial" | "allGoalsFailed"
> & { readonly findings: readonly ReplayFinding[] };

export interface ScoreMatch {
  readonly label: string;
  readonly verdict: Label["verdict"];
  readonly labelSource?: string;
  readonly path: string;
  readonly labelLine: number;
  readonly findingLine: number;
  readonly findingTitle: string;
}

export interface UnlabelledFinding {
  readonly path?: string;
  readonly line?: number;
  readonly title: string;
  readonly severity: string;
}

export interface CaseScore {
  readonly caseId: string;
  readonly file: string;
  readonly run: { readonly partial: boolean; readonly allGoalsFailed: boolean };
  readonly valid: { readonly expected: number; readonly found: number };
  readonly falsePositive: { readonly expected: number; readonly reproduced: number };
  readonly notActionable: { readonly expected: number; readonly reproduced: number };
  readonly matches: readonly ScoreMatch[];
  readonly unlabelled: readonly UnlabelledFinding[];
}

export interface ReplayScore {
  readonly schema: typeof SCORE_SCHEMA;
  readonly cases: readonly CaseScore[];
  readonly aggregate: {
    readonly scoredRuns: number;
    readonly failedRuns: number;
    readonly totalFindings: number;
    readonly unlabelled: number;
    readonly valid: { readonly expected: number; readonly found: number };
    readonly falsePositive: { readonly expected: number; readonly reproduced: number };
    readonly notActionable: { readonly expected: number; readonly reproduced: number };
    readonly recall: number | null;
    readonly rejectedReproductionRate: number | null;
    readonly precisionLowerBound: number | null;
    readonly precisionUpperBound: number | null;
  };
  readonly unscored: readonly string[];
}

export function codePointCompare(left: string, right: string): number {
  let index = 0;
  while (index < left.length && index < right.length) {
    const a = left.codePointAt(index) ?? 0;
    const b = right.codePointAt(index) ?? 0;
    if (a !== b) return a - b;
    index += a > 0xffff ? 2 : 1;
  }
  return left.length - right.length;
}

export function lineDistance(
  left: { readonly line: number; readonly endLine?: number | undefined },
  right: { readonly line: number; readonly endLine?: number | undefined },
): number {
  const leftEnd = Math.max(left.line, left.endLine ?? left.line);
  const rightEnd = Math.max(right.line, right.endLine ?? right.line);
  return Math.max(0, Math.max(left.line, right.line) - Math.min(leftEnd, rightEnd));
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

export function scoreCase(file: string, replay: ScoredReplay, labels: readonly Label[]): CaseScore {
  const unmatched = new Set(replay.findings.keys());
  const matches: ScoreMatch[] = [];
  const counts = { valid: 0, false_positive: 0, not_actionable: 0 };
  const found = { valid: 0, false_positive: 0, not_actionable: 0 };
  for (const label of labels) {
    counts[label.verdict] += 1;
    let best: { index: number; distance: number; finding: ReplayFinding } | undefined;
    for (const index of unmatched) {
      const finding = replay.findings[index];
      if (finding?.path !== label.path || finding.line === undefined) continue;
      const distance = lineDistance({ line: finding.line, endLine: finding.endLine }, label);
      if (distance > LINE_TOLERANCE) continue;
      if (
        best === undefined ||
        distance < best.distance ||
        (distance === best.distance &&
          (finding.line < (best.finding.line ?? 0) ||
            (finding.line === best.finding.line &&
              codePointCompare(finding.title, best.finding.title) < 0)))
      )
        best = { index, distance, finding };
    }
    if (best === undefined) continue;
    unmatched.delete(best.index);
    found[label.verdict] += 1;
    matches.push({
      label: label.id,
      verdict: label.verdict,
      ...(label.source === undefined ? {} : { labelSource: label.source }),
      path: label.path,
      labelLine: label.line,
      findingLine: best.finding.line ?? label.line,
      findingTitle: best.finding.title,
    });
  }
  return {
    caseId: replay.caseId,
    file,
    run: { partial: replay.partial, allGoalsFailed: replay.allGoalsFailed },
    valid: { expected: counts.valid, found: found.valid },
    falsePositive: { expected: counts.false_positive, reproduced: found.false_positive },
    notActionable: { expected: counts.not_actionable, reproduced: found.not_actionable },
    matches,
    unlabelled: [...unmatched].flatMap((index) => {
      const finding = replay.findings[index];
      if (finding === undefined) return [];
      return [
        {
          ...(finding.path === undefined ? {} : { path: finding.path }),
          ...(finding.line === undefined ? {} : { line: finding.line }),
          title: finding.title,
          severity: finding.severity,
        },
      ];
    }),
  };
}

export function aggregateScores(
  cases: readonly CaseScore[],
  unscored: readonly string[],
): ReplayScore {
  const scored = cases.filter((row) => !row.run.allGoalsFailed);
  const sum = (pick: (row: CaseScore) => number) =>
    scored.reduce((total, row) => total + pick(row), 0);
  const valid = {
    expected: sum((row) => row.valid.expected),
    found: sum((row) => row.valid.found),
  };
  const falsePositive = {
    expected: sum((row) => row.falsePositive.expected),
    reproduced: sum((row) => row.falsePositive.reproduced),
  };
  const notActionable = {
    expected: sum((row) => row.notActionable.expected),
    reproduced: sum((row) => row.notActionable.reproduced),
  };
  const unlabelled = sum((row) => row.unlabelled.length);
  const totalFindings = sum((row) => row.matches.length + row.unlabelled.length);
  return {
    schema: SCORE_SCHEMA,
    cases,
    aggregate: {
      scoredRuns: scored.length,
      failedRuns: cases.length - scored.length,
      totalFindings,
      unlabelled,
      valid,
      falsePositive,
      notActionable,
      recall: ratio(valid.found, valid.expected),
      rejectedReproductionRate: ratio(
        falsePositive.reproduced + notActionable.reproduced,
        falsePositive.expected + notActionable.expected,
      ),
      precisionLowerBound: ratio(valid.found, totalFindings),
      precisionUpperBound: ratio(valid.found + unlabelled, totalFindings),
    },
    unscored,
  };
}

function issuePath(issue: { readonly path: readonly PropertyKey[] }): string {
  return issue.path.length === 0 ? "(root)" : issue.path.map(String).join(".");
}

export function parseReplayResult(
  file: string,
  text: string,
): { readonly replay: ScoredReplay; readonly labels?: readonly Label[] } {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${file}: not valid JSON.`);
  }
  const replay = replayOutputSchema.safeParse(value);
  if (!replay.success) {
    const issue = replay.error.issues[0];
    throw new Error(
      `${file}: not a version 2 replay output (${issue === undefined ? "invalid" : `${issuePath(issue)}: ${issue.message}`}).`,
    );
  }
  if (replay.data.labels === undefined) return { replay: replay.data };
  const labels = labelSchema.safeParse(replay.data.labels);
  if (!labels.success) {
    const issue = labels.error.issues[0];
    throw new Error(
      `${file}: invalid labels at labels.${issue === undefined ? "(root)" : `${issuePath(issue)}: ${issue.message}`}`,
    );
  }
  return { replay: replay.data, labels: labels.data.findings };
}

async function resultFiles(paths: readonly string[]): Promise<string[]> {
  const files: string[] = [];
  for (const path of paths) {
    const entry = await stat(path).catch(() => {
      throw new Error(`${path}: path does not exist.`);
    });
    if (!entry.isDirectory()) {
      files.push(path);
      continue;
    }
    const names = (await readdir(path, { withFileTypes: true }))
      .filter((child) => child.isFile() && child.name.endsWith(".json"))
      .map((child) => child.name)
      .sort(codePointCompare);
    files.push(...names.map((name) => join(path, name)));
  }
  return files;
}

export async function scoreReplayFiles(paths: readonly string[]): Promise<ReplayScore> {
  const cases: CaseScore[] = [];
  const unscored: string[] = [];
  for (const file of await resultFiles(paths)) {
    const { replay, labels } = parseReplayResult(file, await readFile(file, "utf8"));
    if (labels === undefined) unscored.push(file);
    else cases.push(scoreCase(file, replay, labels));
  }
  return aggregateScores(cases, unscored);
}

function percent(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

export function scoreMarkdown(score: ReplayScore): string {
  const rows = score.cases.map(
    (row) =>
      `| ${row.caseId} | ${row.run.allGoalsFailed ? "excluded: all goals failed" : row.run.partial ? "partial" : "complete"} | ${row.valid.found}/${row.valid.expected} | ${row.falsePositive.reproduced}/${row.falsePositive.expected} | ${row.notActionable.reproduced}/${row.notActionable.expected} | ${row.unlabelled.length} |`,
  );
  const { aggregate } = score;
  return [
    "| Case | Run | Valid found | False positives reproduced | Not actionable reproduced | Unlabelled |",
    "|:--|:--|--:|--:|--:|--:|",
    ...rows,
    "",
    `Recall: ${percent(aggregate.recall)}. Rejected-finding reproduction: ${percent(aggregate.rejectedReproductionRate)}. Precision between ${percent(aggregate.precisionLowerBound)} and ${percent(aggregate.precisionUpperBound)} (${aggregate.unlabelled} of ${aggregate.totalFindings} findings unlabelled).`,
    `Scored runs: ${aggregate.scoredRuns}; excluded runs where every goal failed: ${aggregate.failedRuns}.`,
    ...(score.unscored.length === 0 ? [] : [`Unscored (no labels): ${score.unscored.join(", ")}`]),
    "",
  ].join("\n");
}

function parseArguments(args: readonly string[]): { results: string[]; output: string } {
  const results: string[] = [];
  let output: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const name = args[index];
    const value = args[index + 1];
    if ((name !== "--results" && name !== "--output") || value === undefined)
      throw new Error(USAGE);
    if (value.startsWith("--")) throw new Error(USAGE);
    if (name === "--results") results.push(value);
    else if (output === undefined) output = value;
    else throw new Error(USAGE);
    index += 1;
  }
  if (results.length === 0 || output === undefined) throw new Error(USAGE);
  return { results, output };
}

export async function runScoreReplayCli(
  args: readonly string[],
  write: (text: string) => void = (text) => {
    process.stdout.write(text);
  },
): Promise<ReplayScore> {
  const { results, output } = parseArguments(args);
  const target = resolve(output);
  const existing = await lstat(target).then(
    () => true,
    () => false,
  );
  if (existing) throw new Error(`${output}: output already exists; nothing was overwritten.`);
  const score = await scoreReplayFiles(results);
  await writeFile(target, `${JSON.stringify(score, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  write(scoreMarkdown(score));
  return score;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  try {
    await runScoreReplayCli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
