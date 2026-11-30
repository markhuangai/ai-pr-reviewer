import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  LABEL_SCHEMA,
  codePointCompare,
  lineDistance,
  runScoreReplayCli,
  scoreReplayFiles,
} from "../scripts/score-replay.js";

const execFileAsync = promisify(execFile);
const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const scorerSource = join(repositoryRoot, "scripts", "score-replay.ts");

interface Finding {
  readonly title: string;
  readonly severity?: string;
  readonly path?: string;
  readonly line?: number;
  readonly endLine?: number;
}

interface Label {
  readonly id: string;
  readonly path: string;
  readonly line: number;
  readonly endLine?: number;
  readonly verdict: "valid" | "false_positive" | "not_actionable";
  readonly source?: string;
}

function replayOutput(
  caseId: string,
  findings: readonly Finding[],
  labels?: readonly Label[] | Record<string, unknown>,
  run: { readonly partial?: boolean; readonly allGoalsFailed?: boolean } = {},
): Record<string, unknown> {
  return {
    version: 2,
    caseId,
    ...(labels === undefined
      ? {}
      : { labels: Array.isArray(labels) ? { schema: LABEL_SCHEMA, findings: labels } : labels }),
    repository: "owner/repository",
    pullRequest: 1,
    baseSha: "a".repeat(40),
    mergeBaseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    partial: run.partial ?? false,
    allGoalsFailed: run.allGoalsFailed ?? false,
    findings: findings.map((finding) => ({
      severity: "MODERATE",
      body: "Body",
      goals: [1],
      locationVerified: finding.path !== undefined,
      ...finding,
    })),
    goals: [],
    verification: [{ path: "ignored.ts", line: 1, title: "Ignored", withheld: true }],
  };
}

async function workspace(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "ai-pr-reviewer-replay-score-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function writeJson(path: string, value: unknown): Promise<string> {
  await writeFile(path, `${JSON.stringify(value)}\n`);
  return path;
}

async function runCli(
  args: readonly string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [scorerSource, ...args], {
      cwd: repositoryRoot,
      encoding: "utf8",
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failure.code ?? -1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

test("line ranges match within two lines and no further", () => {
  assert.equal(lineDistance({ line: 10 }, { line: 10 }), 0);
  assert.equal(lineDistance({ line: 10, endLine: 14 }, { line: 12 }), 0);
  assert.equal(lineDistance({ line: 10 }, { line: 12 }), 2);
  assert.equal(lineDistance({ line: 15 }, { line: 10, endLine: 12 }), 3);
  assert.ok(codePointCompare("\u{1F600}", "￿") > 0);
  assert.ok("\u{1F600}" < "￿");
  assert.ok(codePointCompare("a", "ab") < 0);
  assert.equal(codePointCompare("same", "same"), 0);
});

test("scores exact and two-line matches, rejects three lines, and counts each verdict", async (t) => {
  const directory = await workspace(t);
  const file = await writeJson(
    join(directory, "case.json"),
    replayOutput(
      "case-1",
      [
        { title: "Exact", path: "src/a.ts", line: 10 },
        { title: "Near", path: "src/a.ts", line: 32 },
        { title: "Far", path: "src/b.ts", line: 53 },
        { title: "Rejected again", path: "src/c.ts", line: 7 },
        { title: "Other path", path: "src/d.ts", line: 70 },
        { title: "Summary only" },
        { title: "Path only", path: "src/a.ts" },
      ],
      [
        { id: "exact", path: "src/a.ts", line: 10, verdict: "valid", source: "thread-1" },
        { id: "near", path: "src/a.ts", line: 30, verdict: "valid" },
        { id: "far", path: "src/b.ts", line: 50, verdict: "valid" },
        { id: "fp", path: "src/c.ts", line: 6, endLine: 8, verdict: "false_positive" },
        { id: "na", path: "src/e.ts", line: 1, verdict: "not_actionable" },
      ],
    ),
  );
  const score = await scoreReplayFiles([file]);
  const [row] = score.cases;

  assert.deepEqual(row?.valid, { expected: 3, found: 2 });
  assert.deepEqual(row.falsePositive, { expected: 1, reproduced: 1 });
  assert.deepEqual(row.notActionable, { expected: 1, reproduced: 0 });
  assert.deepEqual(
    row.matches.map((match) => [match.label, match.findingTitle, match.labelSource]),
    [
      ["exact", "Exact", "thread-1"],
      ["near", "Near", undefined],
      ["fp", "Rejected again", undefined],
    ],
  );
  assert.deepEqual(row.unlabelled, [
    { path: "src/b.ts", line: 53, title: "Far", severity: "MODERATE" },
    { path: "src/d.ts", line: 70, title: "Other path", severity: "MODERATE" },
    { title: "Summary only", severity: "MODERATE" },
    { path: "src/a.ts", title: "Path only", severity: "MODERATE" },
  ]);
  assert.equal(score.aggregate.totalFindings, 7);
  assert.equal(score.aggregate.recall, 2 / 3);
  assert.equal(score.aggregate.rejectedReproductionRate, 1 / 2);
  assert.equal(score.aggregate.precisionLowerBound, 2 / 7);
  assert.equal(score.aggregate.precisionUpperBound, 6 / 7);
});

test("matching is one to one with nearest, lower-line, then code-point title order", async (t) => {
  const directory = await workspace(t);
  const file = await writeJson(
    join(directory, "case.json"),
    replayOutput(
      "ties",
      [
        { title: "Zeta", path: "src/a.ts", line: 21 },
        { title: "Alpha", path: "src/a.ts", line: 21 },
        { title: "Lower", path: "src/a.ts", line: 19 },
        { title: "Closest", path: "src/a.ts", line: 20 },
      ],
      [
        { id: "first", path: "src/a.ts", line: 20, verdict: "valid" },
        { id: "second", path: "src/a.ts", line: 20, verdict: "valid" },
        { id: "third", path: "src/a.ts", line: 20, verdict: "valid" },
        { id: "fourth", path: "src/a.ts", line: 20, verdict: "valid" },
        { id: "fifth", path: "src/a.ts", line: 20, verdict: "valid" },
      ],
    ),
  );
  const [row] = (await scoreReplayFiles([file])).cases;

  assert.deepEqual(
    row?.matches.map((match) => [match.label, match.findingTitle]),
    [
      ["first", "Closest"],
      ["second", "Lower"],
      ["third", "Alpha"],
      ["fourth", "Zeta"],
    ],
  );
  assert.deepEqual(row.valid, { expected: 5, found: 4 });
  assert.deepEqual(row.unlabelled, []);
});

test("excludes runs where every goal failed and reports null for empty denominators", async (t) => {
  const directory = await workspace(t);
  const failed = await writeJson(
    join(directory, "failed.json"),
    replayOutput(
      "failed",
      [{ title: "Ignored", path: "src/a.ts", line: 1 }],
      [{ id: "missed", path: "src/a.ts", line: 1, verdict: "valid" }],
      { allGoalsFailed: true, partial: true },
    ),
  );
  const empty = await writeJson(join(directory, "empty.json"), replayOutput("empty", [], []));
  const score = await scoreReplayFiles([failed, empty]);

  assert.equal(score.cases.length, 2);
  assert.deepEqual(score.cases[0]?.run, { partial: true, allGoalsFailed: true });
  assert.equal(score.aggregate.failedRuns, 1);
  assert.equal(score.aggregate.scoredRuns, 1);
  assert.deepEqual(score.aggregate.valid, { expected: 0, found: 0 });
  assert.equal(score.aggregate.recall, null);
  assert.equal(score.aggregate.rejectedReproductionRate, null);
  assert.equal(score.aggregate.precisionLowerBound, null);
  assert.equal(score.aggregate.precisionUpperBound, null);
});

test("the CLI scores directories and repeated results, writes stable JSON, and never overwrites", async (t) => {
  const directory = await workspace(t);
  const results = join(directory, "results");
  await mkdir(results);
  await mkdir(join(results, "nested.json"));
  await writeFile(join(results, "notes.txt"), "not a result\n");
  await writeJson(
    join(results, "b.json"),
    replayOutput(
      "case-b",
      [{ title: "Found", path: "src/b.ts", line: 4 }],
      [{ id: "b", path: "src/b.ts", line: 4, verdict: "valid" }],
    ),
  );
  await writeJson(join(results, "a.json"), replayOutput("case-a", [], undefined));
  const extra = await writeJson(
    join(directory, "extra.json"),
    replayOutput("case-extra", [{ title: "Extra", path: "src/x.ts", line: 1 }], []),
  );
  const first = join(directory, "score-1.json");
  const second = join(directory, "score-2.json");

  const output = await runCli(["--results", results, "--results", extra, "--output", first]);
  assert.equal(output.code, 0, output.stderr);
  assert.equal(
    (await runCli(["--results", results, "--results", extra, "--output", second])).code,
    0,
  );
  const firstText = await readFile(first, "utf8");
  assert.equal(firstText, await readFile(second, "utf8"));
  const score = JSON.parse(firstText) as {
    cases: { caseId: string; file: string }[];
    unscored: string[];
    aggregate: Record<string, unknown>;
  };
  assert.deepEqual(
    score.cases.map((row) => [row.caseId, row.file]),
    [
      ["case-b", join(results, "b.json")],
      ["case-extra", extra],
    ],
  );
  assert.deepEqual(score.unscored, [join(results, "a.json")]);
  assert.equal(score.aggregate.precisionLowerBound, 1 / 2);
  assert.equal(score.aggregate.precisionUpperBound, 1);
  assert.equal(Object.hasOwn(score.aggregate, "precision"), false);
  assert.match(output.stdout, /\| case-b \| complete \| 1\/1 \| 0\/0 \| 0\/0 \| 0 \|/u);
  assert.match(output.stdout, /Precision between 50\.0% and 100\.0%/u);
  assert.match(output.stdout, /Unscored \(no labels\): .*a\.json/u);

  const printed: string[] = [];
  const inProcess = await runScoreReplayCli(
    ["--results", results, "--results", extra, "--output", join(directory, "score-3.json")],
    (text) => printed.push(text),
  );
  assert.equal(`${JSON.stringify(inProcess, null, 2)}\n`, firstText);
  assert.equal(printed.join(""), output.stdout);

  const refused = await runCli(["--results", results, "--output", first]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /output already exists; nothing was overwritten/u);
  assert.equal(await readFile(first, "utf8"), firstText);
});

test("the CLI fails on unreadable, non-replay, or mislabelled results and on bad arguments", async (t) => {
  const directory = await workspace(t);
  const notJson = join(directory, "not-json.json");
  await writeFile(notJson, "{");
  const notReplay = await writeJson(join(directory, "version-1.json"), { version: 1 });
  const badLabels = await writeJson(
    join(directory, "bad-labels.json"),
    replayOutput(
      "bad",
      [],
      [
        { id: "same", path: "src/a.ts", line: 1, verdict: "valid" },
        { id: "same", path: "src/a.ts", line: 2, verdict: "valid" },
      ],
    ),
  );
  const unknownKey = await writeJson(
    join(directory, "unknown-key.json"),
    replayOutput("unknown", [], { schema: LABEL_SCHEMA, findings: [], extra: true }),
  );
  const backwards = await writeJson(
    join(directory, "backwards.json"),
    replayOutput(
      "backwards",
      [],
      [{ id: "range", path: "src/a.ts", line: 5, endLine: 4, verdict: "valid" }],
    ),
  );
  const output = join(directory, "score.json");
  const cases: readonly [readonly string[], RegExp][] = [
    [
      ["--results", join(directory, "missing.json"), "--output", output],
      /missing\.json: path does not exist\./u,
    ],
    [["--results", notJson, "--output", output], /not-json\.json: not valid JSON\./u],
    [
      ["--results", notReplay, "--output", output],
      /version-1\.json: not a version 2 replay output \(version: /u,
    ],
    [
      ["--results", badLabels, "--output", output],
      /bad-labels\.json: invalid labels at labels\.findings\.1\.id: Duplicate label id "same"\./u,
    ],
    [
      ["--results", unknownKey, "--output", output],
      /unknown-key\.json: invalid labels at labels\.\(root\): /u,
    ],
    [
      ["--results", backwards, "--output", output],
      /backwards\.json: invalid labels at labels\.findings\.0\.endLine: endLine must be at least line\./u,
    ],
    [
      ["--output", output],
      /^Usage: npm run replay:score -- --results <file-or-directory>\.\.\. --output <json>$/mu,
    ],
    [["--results", notJson], /^Usage: /mu],
    [["--results", "--output", output], /^Usage: /mu],
    [["--results", notJson, "--output", output, "--output", output], /^Usage: /mu],
    [["--verbose", "--results", notJson], /^Usage: /mu],
  ];
  for (const [args, expected] of cases) {
    const result = await runCli(args);
    assert.equal(result.code, 1, args.join(" "));
    assert.match(result.stderr, expected);
  }
  await assert.rejects(readFile(output, "utf8"), { code: "ENOENT" });
  await assert.rejects(
    runScoreReplayCli(["--results", notReplay, "--output", output], () => undefined),
    /not a version 2 replay output/u,
  );
});

test("importing the scorer runs nothing", async () => {
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `await import(${JSON.stringify(pathToFileURL(scorerSource).href)});`,
    ],
    { cwd: repositoryRoot, encoding: "utf8" },
  );
  assert.equal(stdout, "");
  assert.equal(stderr, "");
});
