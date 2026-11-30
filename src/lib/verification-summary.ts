import { escapeHtmlText, escapeMarkdownText } from "./redaction.js";
import type { WithheldFinding } from "./types.js";

const MAX_WITHHELD_ENTRIES = 20;
const MAX_WITHHELD_DETAILS_BYTES = 10_000;
const SEVERITY_LABELS = { CRITICAL: "Critical", HIGH: "High", MODERATE: "Moderate", LOW: "Low" };

export function withheldFindingKey(finding: {
  readonly path?: string | undefined;
  readonly line?: number | undefined;
  readonly title: string;
  readonly body: string;
}): string {
  return JSON.stringify([finding.path ?? "", finding.line ?? "", finding.title, finding.body]);
}

export function verificationBodyLine(withheld: readonly WithheldFinding[] | undefined): string {
  if (withheld === undefined || withheld.length === 0) return "";
  return `${withheld.length} finding(s) were withheld after independent verification; see the workflow summary.`;
}

export function withheldFindingsDetails(withheld: readonly WithheldFinding[]): string {
  if (withheld.length === 0) return "";
  const render = (rows: readonly string[]) => {
    const omitted = withheld.length - rows.length;
    return [
      "<details>",
      `<summary>🛡️ Withheld after verification · ${withheld.length}</summary>`,
      "",
      "An independent verifier read the cited file and refuted these findings with high confidence, so they were not published.",
      "",
      "| Severity | Finding | Location | Verifier rationale |",
      "|:--|:--|:--|:--|",
      ...rows,
      ...(omitted === 0
        ? []
        : ["", `> ${omitted} additional withheld finding(s) omitted; see the workflow logs.`]),
      "",
      "</details>",
    ].join("\n");
  };
  const rows: string[] = [];
  for (const finding of withheld.slice(0, MAX_WITHHELD_ENTRIES)) {
    const location = `<code>${escapeHtmlText(`${finding.path}:${finding.line}`).replace(/\|/gu, "&#124;")}</code>`;
    const row = `| ${SEVERITY_LABELS[finding.severity]} | ${escapeMarkdownText(finding.title)} | ${location} | ${escapeMarkdownText(finding.rationale)} |`;
    if (Buffer.byteLength(render([...rows, row]), "utf8") > MAX_WITHHELD_DETAILS_BYTES) break;
    rows.push(row);
  }
  return render(rows);
}
