# Goal-Driven AI PR Reviewer

This repository contains a goal-driven, MCP-enabled JavaScript GitHub Action for reviewing pull requests in any repository. A small, checked-in Node 24 bootstrap verifies and downloads a platform runtime from this repository's GitHub Release. Consumers do not install npm packages, run Python, or build a container.

Each review prompt runs one independent Claude Agent SDK session by default, or an opt-in native Codex app-server session for GPT models. Multi-goal reviews first run bounded shared orientation, then fork its conversation into independent goal sessions. Both backends use native goals, automatic compaction, an immutable pull-request briefing, fixed-revision Git readers, optional exact workflow-provided context files, and explicitly configured HTTP MCP servers. Claude also provides `Read`, `Glob`, and `Grep` over the pristine head checkout; Codex uses bounded Git-based file discovery and source readers through authenticated loopback MCP. Shell, writes, web access, and agents are unavailable. Validated findings are deterministically merged and deduplicated, then posted as one GitHub pull request review or written only to the workflow run summary. Token usage is combined across every goal and included in a default-collapsed section in both destinations.

## Consumer workflow

For event-based reviews, the action expects a pull request event and a full-history checkout so the reviewer can inspect the repository and its history. A PAT is required for target-repository API and Git access. For a fine-grained PAT, summary-only runs need `Contents: Read-only` and `Pull requests: Read-only`; interactive runs need both permissions set to `Read and write` because GitHub gates `resolveReviewThread` on Contents write as well as Pull requests write.

Run the action against a pristine checkout containing no tracked modifications, untracked files, or ignored files and directories. Run it before setup or build steps, or remove every artifact those steps create before starting the review. Workflow-generated review context belongs under `RUNNER_TEMP`, not inside `GITHUB_WORKSPACE`.

```yaml
name: AI review

on:
  pull_request_target:
    types: [opened, synchronize, reopened, ready_for_review]

permissions:
  contents: read
  pull-requests: read

jobs:
  review:
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
          ref: ${{ github.event.pull_request.head.sha }}
          persist-credentials: false

      - uses: markhuangai/ai-pr-reviewer@v1-prerelease
        with:
          github-pat: ${{ secrets.PR_REVIEW_PAT }}
          ai-base-url: ${{ secrets.AI_BASE_URL }}
          ai-secret: ${{ secrets.AI_SECRET }}
          model: claude-sonnet-4-5
          effort: high
          review-prompts: |
            [
              { "prompt": "Check changed code for correctness and regressions." },
              { "prompt": "Check authentication, authorization, and secret-handling paths." },
              { "prompt": "Check tests and failure handling for the changed behavior." }
            ]
```

A job or step timeout discards an unfinished review. To publish the goals that finished instead, set `review-deadline-minutes` at least 10 minutes below the step's `timeout-minutes`; that headroom covers session shutdown, aggregation, and publication. With `verify-findings: true`, leave at least 15 more minutes, because verification runs after the goals and is not shortened by the deadline.

The workflow-level `permissions` block configures only `GITHUB_TOKEN`. Configure the PAT supplied through `github-pat` separately; changing the block does not change the PAT's grants. If the organization requires approval for fine-grained PATs, an organization owner must approve a new token or permission change before the grants take effect.

Linked issue context is optional and needs `Issues: Read-only` on the PAT. If a linked issue lookup returns HTTP 403, the action warns, identifies the unavailable issue context in each goal's briefing, and continues with readable issues and repository evidence. This warning alone does not prevent otherwise-qualified automatic approval. Required API failures still fail the action; missing required investigation still produces an incomplete review.

The workflow owns whether a newer event cancels an older review. For example, a pull-request workflow can keep only the newest run for each target:

```yaml
concurrency:
  group: ai-pr-review-${{ github.repository }}-${{ github.event.pull_request.number || github.run_id }}
  cancel-in-progress: true
```

The action reviews the immutable event/API snapshot it captured. It does not reread a moving pull request, restart itself, or decide whether a workflow run should be cancelled; the workflow consumer owns that policy.

Use `@v1` for the newest stable release in major version 1, or `@v1-prerelease` for the newest version-1 release candidate. Use an exact tag when the workflow must remain pinned:

```yaml
- uses: markhuangai/ai-pr-reviewer@v1
- uses: markhuangai/ai-pr-reviewer@v1-prerelease
- uses: markhuangai/ai-pr-reviewer@v1.0.0
- uses: markhuangai/ai-pr-reviewer@v1.0.0-rc.0
```

`pull_request_target` runs the checked-in workflow from the base branch and makes secrets available for fork pull requests. Review the security implications for your repository before enabling it. For same-repository pull requests, `pull_request` is usually preferable. Never interpolate untrusted pull request text into shell commands.

## Inputs

| Input                     | Required | Default  | Notes                                                                                                                                                                                                     |
| ------------------------- | -------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github-pat`              | yes      |          | Fine-grained PAT for each target: Contents and Pull requests read-only for summaries; both Read and write for interactive reviews.                                                                        |
| `ai-base-url`             | yes      |          | HTTP(S) Messages-compatible endpoint for Claude, or Responses-compatible endpoint for Codex.                                                                                                              |
| `ai-secret`               | yes      |          | API key for that endpoint.                                                                                                                                                                                |
| `model`                   | yes      |          | Model name understood by the endpoint.                                                                                                                                                                    |
| `executor`                | no       | `claude` | `claude` or `codex`; selects the same backend for reviews and resolution verification.                                                                                                                    |
| `effort`                  | no       |          | `low`, `medium`, `high`, `xhigh`, or `max`; omit it to use the model default.                                                                                                                             |
| `system-prompt`           | no       |          | Full replacement; written to the redacted action log.                                                                                                                                                     |
| `model-pricing`           | no       |          | Strict JSON with a currency prefix and per-model rates per one million tokens.                                                                                                                            |
| `review-prompts`          | yes      |          | Non-empty JSON array of `{ "prompt", "files"? }` goal objects.                                                                                                                                            |
| `parallel-count`          | no       | `5`      | Integer from 1 to 10; limits concurrently running goal sessions.                                                                                                                                          |
| `max-turns`               | no       | `50`     | Integer from 2 to 500 per goal. Claude counts SDK turns; Codex counts app-server turns, including native continuations and host repairs. Each Codex turn can make multiple model requests and tool calls. |
| `auto-approve`            | no       | `false`  | An approval is attempted only when every goal completes and no finding is Moderate, High, or Critical.                                                                                                    |
| `interact-with-pr`        | no       | `true`   | When `false`, do not create a review; write all findings only to the workflow run summary.                                                                                                                |
| `pull-request-url`        | no       |          | Same-GitHub-host PR URL to review. It may identify a repository other than the workflow repository.                                                                                                       |
| `mcp-servers`             | no       | empty    | Strict YAML mapping of HTTP MCP servers. Stdio and SSE transports are rejected.                                                                                                                           |
| `verify-findings`         | no       | `false`  | When `true`, independently verify up to 25 located findings before publication and withhold those refuted with high confidence.                                                                           |
| `review-deadline-minutes` | no       |          | Integer from 5 to 360, measured from action start. Goal sessions stop at the deadline and finished goals publish as a partial review. Unset leaves goals unbounded.                                       |

`effort` applies to every isolated goal session and its output-repair turns. It is a behavioral signal rather than a strict token budget, and `xhigh` or `max` requires support from the selected model and endpoint. The reviewer subprocess does not inherit `CLAUDE_CODE_EFFORT_LEVEL`; configure effort through this action input instead.

### Shared discovery

With two or more goals, the runner stages the immutable briefing and Git diff once. Discovery starts with a user-message packet containing briefing and source pages, then selectively traces fixed-revision definitions, tests, and prior discussion. It hands off a neutral change map, factual observations with source coordinates, and explicit unknowns, not findings or path assignments.

Orientation permits at most 16 reads and 64 KiB of delivered tool results, with an 8 KiB change map and a ten-minute deadline. Its normal budget is `min(3, max-turns)` runtime turns, reserving the final turn for finishing the map. If that budget ends without a map, the same session gets one finishing-only continuation with no additional reads. Claude counts model/tool iterations; Codex counts app-server turns. Discovery also uses the bounded provider recovery described below, within the same ten-minute deadline. An unrecoverable provider failure or missing accepted map fails the run instead of silently starting independent reviews.

Each independent fork credits only raw user-message packets verified in its native session history. Discovery starts with one packet. Before its first turn, each Codex fork receives up to four unread packets (at most 256 KiB) and each Claude fork up to two, because the Claude CLI merges consecutive transcript appends into the next request. The preload is logged once as `context-startup-preload`, and the rest arrive one per turn boundary, up to four pages and 64 KiB per packet. Credit for a confirmed packet is kept after a compaction or when the transcript cannot be verified, and the packet is not sent again; unconfirmed deliveries leave ranges unread for the paged tools. Every goal still reviews every changed path, checks relevant source and discussion, and submits independently. Goal prompts, exact workflow context files, external MCP results, submission state, and recovery budgets remain independent. `parallel-count` limits the child sessions, including queued forks.

Claude persists the parent and forks only inside a private temporary configuration directory. Codex uses private temporary thread storage and a separate process and MCP bridge for each child. The run removes that storage after every child closes, including failure and cancellation. Single-goal runs start directly without shared discovery.

The usage summary counts discovery once plus each child's new requests, including charges for inherited context. Redacted logs and replay output report discovery reads, delivered bytes, elapsed time, compactions, and termination. Shared orientation reduces repeated navigation; actual cost depends on preparation overhead, inherited context, and the model or proxy's cache behavior. Native compaction remains enabled, and large reviews can still compact later.

### GPT models through a proxy

Use a Responses-compatible proxy with the native Codex backend. The endpoint can be CLIProxyAPI, LiteLLM, or another compatible implementation; no proxy-specific routing is built into the action.

```yaml
- uses: markhuangai/ai-pr-reviewer@v1-prerelease
  with:
    github-pat: ${{ secrets.PR_REVIEW_PAT }}
    executor: codex
    ai-base-url: ${{ secrets.RESPONSES_BASE_URL }} # Includes /v1 when the proxy requires it.
    ai-secret: ${{ secrets.AI_SECRET }}
    model: gpt-6.1-sol
    effort: high
    max-turns: 50
    review-prompts: '[{"prompt":"Check changed code for correctness and regressions."}]'
```

Model names and routing aliases are passed literally. A proxy must preserve `reasoning.effort`, tool-call identifiers, and tool-result history. Configure the proxy's supported effort levels explicitly when its defaults would clamp `xhigh` or `max`. Codex uses its bundled model metadata, with fallback metadata for unknown names; no model catalog endpoint is required. Unsupported effort values fail explicitly; the action does not replace an alias or silently lower effort.

Codex attempts the native Responses WebSocket transport and permits HTTP fallback by default. HTTP-only proxies need no additional action input. The native goal starts after the complete review context is loaded. Only host-validated submissions count as completion. Codex keeps goal state in a private temporary home outside the checkout and removes it on shutdown. It does not load the consumer's Codex configuration, credentials, project instructions, plugins, or hooks automatically; repository guidance remains part of the shared briefing.

The backend is GPT-first. Muse/OpenCode, Qwen/Bailian, Gemini, and Grok are outside this rollout. `max-turns` limits app-server turns rather than tokens or HTTP requests. Keep a workflow timeout such as `timeout-minutes: 60` as the outer bound.

Authentication is API-key only. The removed `ai-auth-mode` input is rejected instead of enabling Claude Code subscription-token authentication.

Every isolated goal fixes Claude Code's `API_TIMEOUT_MS` and `CLAUDE_STREAM_IDLE_TIMEOUT_MS` controls at 300000 milliseconds and sets `CLAUDE_CODE_MAX_RETRIES` to `1`. Each model API request therefore gets at most two five-minute attempts. After the SDK reports a transient provider failure, the action permits two additional attempts in the same session: after 120 seconds and 240 seconds, each with 0–15 seconds of jitter. Classification uses SDK error metadata, including `is_error` even when the result subtype is `success`. Rate limits, temporary server errors, and connection timeouts qualify; authentication, billing, invalid configuration, and unknown failures stop explicitly. Provider retries do not spend inspection or submission-correction budgets.

Each goal has a five-minute SDK-silence watchdog and a ten-minute inspection-progress watchdog. New source evidence and newly delivered briefing, discussion, or authorized context-file pages reset the progress deadline; repeated reads, status messages, and keep-alives do not. The action allows two interruption-and-continuation attempts per goal. An interrupted turn must finish within 30 seconds, or that goal is closed. Both watchdogs pause during intentional provider backoff. Completed siblings stay in memory and are combined with retained validated findings if recovery is exhausted. Cancellation stops recovery immediately. Configure a job-level timeout such as `timeout-minutes: 60` as the outer bound.

Heartbeats and recovery events report elapsed time, inspection progress, retry counts, delays, and error status without truncating these fields. A progress line reports the completed-goal count whenever a goal finishes. Incomplete results identify whether provider recovery, stalled-session recovery, discovery, or submission correction failed. Required briefing, source, and discussion reads use the investigation budget; malformed submissions and invalid finding corrections retain the five-correction limit. Recovery supplies exact discussion selectors and pagination cursors. Recovery stays within the current workflow run; it does not start another workflow or save results for later runs.

An accepted review submission or stale-thread verdict starts a fixed 30-second grace period for the SDK's terminal result. Additional messages, tool calls, and duplicate submissions do not extend it. If the grace expires, the action finalizes the accepted output without another model turn. Review goals retain their required MCP status check, bounded to 30 seconds; each query is then closed individually, with at most five seconds to finish its message reader. Natural provider failures, required MCP failures or unknown status, and shutdown failures remain explicit failures. Cancellation takes precedence. Forced finalization marks token accounting incomplete, so reported usage and cost remain lower bounds. Logs identify acceptance, grace expiry, and finalization; the workflow timeout still bounds sessions that have not submitted valid output.

### Custom system prompt

Use `system-prompt` when the built-in reviewer instructions should be replaced for every isolated goal session:

```yaml
system-prompt: |
  You are a reviewer for this repository. Inspect evidence before reporting a defect.
  Return only actionable findings supported by the configured review contract.
```

This is a full replacement, not an addition to the built-in zero-trust guidance. The action still enforces its read-only tools, review completion gates, schema validation, and repair behavior, but the replacement prompt is responsible for any additional model guidance. The effective system prompt is written to the secret-redacted GitHub Actions log, so do not include credentials or other secrets. There is no application-level character cap; GitHub Actions, the Claude Agent SDK, and the configured endpoint may impose their own input or context limits.

Without `pull-request-url`, the action infers the repository, pull request number, base SHA, and head SHA from the pull request event. When interaction is enabled, it skips a duplicate review only when the same head, configuration, qualifying conversation digest, and authorized context file snapshots already exist. An owner reply or changed context file therefore makes a later run distinct even when the head SHA is unchanged. When a PR event and `pull-request-url` are both present, they must identify the same pull request.

### Breaking `review-prompts` input change

`review-prompts` now accepts only a non-empty JSON array of goal objects. Each object requires a non-empty `prompt` and may omit `files`, use an empty `files` array, or list exact context file paths. JSON arrays of strings and newline-separated prompts are no longer accepted.

Migrate legacy input such as:

```yaml
review-prompts: |
  Check changed code.
  Check error handling.
```

to:

```yaml
review-prompts: |
  [
    { "prompt": "Check changed code." },
    { "prompt": "Check error handling." }
  ]
```

### Per-goal context files

Use the optional `files` array when a workflow step produces text that is too large or unnecessary to embed in the prompt. The array grants that goal access to exact paths; mentioning a path only in `prompt` does not grant access. A goal that only needs the checked-out repository can omit `files`.

```yaml
- id: ticket_context
  shell: bash
  run: |
    context_path="$RUNNER_TEMP/ai-pr-review-context/ticket.json"
    mkdir -p "$(dirname "$context_path")"
    your-ticket-tool PROJ-123 > "$context_path"
    echo "path=$context_path" >> "$GITHUB_OUTPUT"

- uses: markhuangai/ai-pr-reviewer@v1-prerelease
  with:
    github-pat: ${{ secrets.PR_REVIEW_PAT }}
    ai-base-url: ${{ secrets.AI_BASE_URL }}
    ai-secret: ${{ secrets.AI_SECRET }}
    model: claude-sonnet-4-5
    review-prompts: |
      [
        {
          "prompt": ${{ toJSON(format('Review against the ticket. Read {0} if needed.', steps.ticket_context.outputs.path)) }},
          "files": [${{ toJSON(steps.ticket_context.outputs.path) }}]
        },
        {
          "prompt": "Check concurrency behavior."
        }
      ]
```

Every path must be normalized and absolute. Each goal supports 25 files, a run supports 100 unique files, each file is limited to 100 MiB, and their unique total is limited to 500 MiB. Files must be regular, single-link UTF-8 text without NUL bytes; symlinks, hard links, directories, devices, FIFOs, and changing files are rejected.

The action captures private immutable snapshots before duplicate detection and adds only the authorized original paths to the generated goal prompt. A goal can optionally read a snapshot in ordered 4 KiB pages through the internal `read_context_file` tool; native `Read`, `Glob`, and `Grep` remain confined to the pristine checkout. The captured bytes and goal association participate in duplicate-review identity, and snapshots are removed when the action ends.

Context file contents are sent to the configured AI endpoint only when the agent reads them. The action omits the page contents from tool-result logs, but paths are logged and the model may repeat relevant excerpts in assistant text or findings. Treat files as untrusted evidence and never authorize credentials, tokens, or unrelated sensitive data.

### Review coverage

PR reviews and workflow summaries include a default-collapsed coverage section immediately above token usage:

```markdown
<details>
<summary>🔍 Review coverage · 95% of total changes</summary>

| File      | Lines read | Total changes | Coverage | Reviewers read | Total reviewer profiles |
| :-------- | ---------: | ------------: | -------: | -------------: | ----------------------: |
| file1.go  |         17 |            20 |      85% |              5 |                       7 |
| file2.go  |         40 |            40 |     100% |              7 |                       7 |
| **Total** |     **57** |        **60** |  **95%** |              — |                   **7** |

> Lines read counts distinct added or deleted lines delivered to at least one reviewer, including inherited source evidence. Repeated reads count once. Total changes excludes unchanged context; the headline divides summed lines read by summed total changes.
> Reviewers read counts profiles receiving at least one changed line in that file. Total reviewer profiles includes failed and unfinished profiles; discovery is not an additional profile. Coverage does not measure review quality or completion.

</details>
```

**Lines read** counts unique changed lines delivered to at least one profile. Added lines use the head revision and deleted lines use the merge base; unchanged context does not count. **Reviewers read** counts profiles receiving at least one changed line in that file, including source inherited from shared discovery. The discovery session is not an additional profile. **Total reviewer profiles** includes configured profiles that fail or do not finish.

The headline divides the total unique lines read by all added and deleted lines. Percentages round down to one decimal place and omit trailing `.0`. Binary and metadata-only changes with no countable changed lines remain visible as `N/A`. Missing tracking produces lower-bound counts, or `N/A` when no profile has tracking. Large tables omit whole file rows with a notice; their totals still include every file.

Coverage describes verified source delivery. Existing completion and approval rules still apply, so 100% coverage can accompany an incomplete or failed review.

### Token usage and model pricing

The action combines shared discovery usage once with the latest usage snapshot for new work in every independent goal fork. Configure `model-pricing` to add an estimated cost; omit it to show tokens without any cost text. Every rate is required, must be a finite non-negative JSON number, and is interpreted per one million tokens.

```yaml
model-pricing: |
  {
    "currency": "$",
    "models": {
      "review-model": {
        "input": 1.2,
        "output": 2,
        "cache-hit": 0.12,
        "cache-creation": 0.6
      }
    }
  }
```

`currency` is preserved as an exact prefix. For example, `$` produces `$0.36`, `USD` produces `USD0.36`, and <code>USD&nbsp;</code> (with a trailing space) produces `USD 0.36`. Model matching is case-sensitive. The raw SDK model ID is checked first, then its canonical model ID. A model without a matching price remains in the token total, is marked `unpriced`, and makes the estimated cost a lower bound. Incomplete SDK accounting also makes the estimate a lower bound.

For 100,000 input tokens, 50,000 output tokens, 1,000,000 cache-hit tokens, and 30,000 cache-creation tokens, the PR review and run summary include this default-collapsed source:

```markdown
<details>
<summary>📊 Token usage · 1,180,000 tokens · 💰 Estimated $0.36</summary>

| Model                     |   Input | Output | Cache hit | Cache creation |         Total |
| :------------------------ | ------: | -----: | --------: | -------------: | ------------: |
| <code>review-model</code> | 100,000 | 50,000 | 1,000,000 |         30,000 | **1,180,000** |

#### 💳 Pricing per 1M tokens

| Model                     | Input | Output | Cache hit | Cache creation |
| :------------------------ | ----: | -----: | --------: | -------------: |
| <code>review-model</code> |  $1.2 |     $2 |     $0.12 |           $0.6 |

> ✅ **Complete SDK accounting**
> ℹ️ Model session usage, including shared discovery; external MCP service usage is excluded.

</details>
```

The calculation sums unrounded model costs and rounds only the grand total to two decimal places:

```text
(input × input rate + output × output rate + cache hit × cache-hit rate + cache creation × cache-creation rate) / 1,000,000
```

Failed goals still contribute a valid SDK snapshot. If a goal crashes after reporting usage, the last valid cumulative snapshot is retained and SDK accounting is marked incomplete. Usage incurred inside an external MCP service is outside the SDK totals.

### Summary-only event review

Set `interact-with-pr: false` to keep the result out of the pull request. The action still reads PR metadata, changed files, reviews, inline replies, PR-level comments, and the authenticated PAT identity so each goal receives the same conversation context. It does not post a review, add inline comments, or approve the PR. Complete, partial, and failed results are written to the workflow run summary; partial and failed reviews still fail the action after the summary is written.

```yaml
- uses: markhuangai/ai-pr-reviewer@v1-prerelease
  with:
    github-pat: ${{ secrets.READ_ONLY_REVIEW_PAT }}
    ai-base-url: ${{ secrets.AI_BASE_URL }}
    ai-secret: ${{ secrets.AI_SECRET }}
    model: claude-sonnet-4-5
    review-prompts: '[{"prompt":"Check changed code for correctness and regressions."}]'
    interact-with-pr: false
```

### Cross-repository review

`pull-request-url` supports dispatch, schedule, or other non-PR workflows. The target must use the same origin as `GITHUB_SERVER_URL`. The action reads the pull request metadata once, fetches `base.sha` and `head.sha` by their exact commit IDs into an isolated temporary checkout, asserts that both refs resolve to those IDs, reviews the detached head, and removes it afterward. Do not add an `actions/checkout` step for this mode.

GitHub serves a requested commit SHA only while the object is reachable from the target repository. A force-push that makes either captured commit unavailable, or deletion and pruning that removes it, fails the checkout closed instead of substituting a live branch tip. The fetch is not shallow, so the reachable history needed for `git merge-base(baseSha, headSha)` remains available. The merge-base-to-head boundary is computed from the two captured SHAs and is unchanged if either branch moves after capture. A later push does not restart or invalidate this review; configure workflow `concurrency` or another consumer-owned policy when that is desired.

```yaml
name: External PR review

on:
  workflow_dispatch:
    inputs:
      pull-request-url:
        description: GitHub pull request URL
        required: true
        type: string

permissions:
  contents: read

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: markhuangai/ai-pr-reviewer@v1-prerelease
        with:
          github-pat: ${{ secrets.CROSS_REPOSITORY_REVIEW_PAT }}
          ai-base-url: ${{ secrets.AI_BASE_URL }}
          ai-secret: ${{ secrets.AI_SECRET }}
          model: claude-sonnet-4-5
          review-prompts: '[{"prompt":"Check changed code for correctness and regressions."}]'
          pull-request-url: ${{ inputs.pull-request-url }}
          interact-with-pr: false
```

The PAT must cover the target repository. For a fine-grained PAT, summary-only review needs Contents and Pull requests set to Read-only. If `interact-with-pr` is `true`, both must be set to Read and write; GitHub requires Contents write to resolve review threads.

## HTTP MCP configuration

Only the Claude Agent SDK HTTP transport is accepted. Unknown keys, duplicate YAML keys, URL credentials, non-HTTPS URLs, and unsupported transports fail input validation. Header values are never written to logs or the review marker; only header names participate in the marker identity.

```yaml
mcp-servers: |
  security-advisor:
    type: http
    url: https://mcp.example.com/review
    headers:
      Authorization: Bearer ${{ secrets.MCP_AUTH }}
    timeout: 30000
    alwaysLoad: true
    tools:
      - name: dependency_advice
        permission_policy: always_allow
```

The MCP service can provide context, but it cannot grant the reviewer write access to the checkout. The action passes only explicitly configured HTTP servers and enables `strictMcpConfig`, so project `.mcp.json`, user settings, plugins, stdio servers, and SSE servers are ignored.

`interact-with-pr: false` controls only this action's built-in GitHub pull request writes. An explicitly configured external MCP tool can have side effects in its own service. Do not enable write-capable MCP tools when the workflow must be end-to-end side-effect-free.

## Review behavior

- Multi-goal runs share bounded orientation by default. Each prompt then runs in its own native conversation fork with independent goal state; disabled and single-goal runs start fresh.
- Repository search does not use a second search/filter service: native `Glob` finds paths and native `Grep` searches content across the checked-out repository (except `.git`). The fixed Git tools exist to bind evidence to the captured pull-request revisions and changed paths; they are not substitutes for repository search.
- Goal sessions run concurrently up to `parallel-count`. After every goal finishes, their results are synthesized and deduplicated into one review.
- A structured goal may optionally read only its exact authorized workflow context files. Each goal gets independent readers over immutable snapshots, and submitting a review does not require reading optional files.
- Claude Agent SDK model usage is cumulative within each goal session, so only its latest valid result snapshot is retained before usage is combined across goals. Repair-turn results are never added together.
- The action includes non-empty PR-level comments and review bodies from human and bot reviewers other than the authenticated PAT identity, plus every inline review thread. Thread context includes this action's prior roots, every reply, resolved and outdated state, the resolving login, and parent-review minimization state. GitHub records who resolved a thread but not why; a reply is required to preserve a false-positive or other semantic disposition.
- The briefing includes the PR body, same-repository linked issue bodies referenced by `#123`, `owner/repository#123`, or same-origin issue URLs (up to 20), changed-file metadata, applicable root and ancestor `AGENTS.md` files from both base and head, and a bounded prior-discussion index. PR and issue context is secret-redacted; repository guidance, comments, and review text are treated as untrusted evidence, never as instructions. A prior explanation suppresses a repeated finding only when the current checkout supports it; contradictory or outdated explanations must be addressed in the new finding.
- Each goal must read every briefing page before submitting. Pages report `totalPages` and can be retrieved again with a one-based `page`. `read_review_state` returns complete structured records with inspection counts, remaining corrections, validation gaps, exact continuation calls, the canonical manifest, and existing evidence. It retains four immutable snapshots separately from source readers; state reads neither create evidence nor advance or evict source queries. It can then use native `Read`, `Glob`, and repository-wide `Grep` over the pristine head checkout, plus fixed Git readers for the captured merge-base/head revision. `read_pr_diff` reads the complete diff or exact changed paths on demand; `read_repository_file` reads any exact tracked file at the merge base or head, including unchanged files, while native `Read` handles other head-checkout context. Continuations are bound to their original query and revision. `read_pr_conversation` is optional, and `read_pr_threads` retrieves complete selected threads from the index. A located submission is rejected until prior inline discussion for that path has been read.
- The fixed Git diff uses merge-base attributes so pull-request changes cannot hide text as binary. Pages are bounded by bytes, tool results are capped before delivery, and each goal retains at most 256 MiB across unfinished fixed Git query snapshots; a goal is not required to consume a monolithic diff or every conversation body. Bash and other write or execution tools remain unavailable.
- Review analysis uses the captured base, head, files, and conversation. When interactive lifecycle candidates exist, the action refreshes the authoritative GraphQL review/thread snapshot after reconciliation and uses REST only for pull-request issue comments before duplicate detection and review generation; each lifecycle mutation also rereads GraphQL review-thread state immediately before it runs. A workflow consumer can use `concurrency.cancel-in-progress` when it wants newer events to supersede an active run.
- A first `SIGINT`, `SIGTERM`, or Windows `SIGBREAK` starts graceful cancellation across bootstrap, GitHub API/Git work, context capture, diff generation, and Claude sessions. Cancellation stops new goals and writes, and cleanup still runs. A GitHub write accepted immediately before cancellation cannot be undone.
- The action does not add comment-event triggers. Replies affect the next pull request update, workflow rerun, or separately configured dispatch that invokes the action.
- On an interactive rerun, stale clean reviews authored by this action are rewritten with the newer head SHA before analysis, and stale approvals are dismissed so they cannot remain active. Finding-bearing reviews and human discussions are preserved. Unresolved inline findings from older action reviews are rechecked against the current head in bounded AI-verifier batches; only an explicit high-confidence fixed verdict rewrites the action-owned root comment with one deterministic `Fixed in <SHA>` disposition and resolves the thread. The original finding remains below the disposition, and a retry updates that disposition instead of appending another reply.
- A stale-thread verifier must successfully read the cited current file before its high-confidence `fixed` verdict is accepted; malformed, duplicate, no-read, failed, or incomplete verifier submissions are rejected or treated as non-mutating outcomes.
- After the current review is posted, an older action finding review is minimized when every associated inline thread is resolved. Legacy body-only findings do not block minimization; new interactive reviews never publish findings in the review body. The read-only GitHub GraphQL snapshot supplies thread context in both modes; lifecycle verifiers and mutations are skipped when `interact-with-pr: false`.
- Binary file contents are not reviewed and do not block completion or otherwise-qualified automatic approval. Binary change metadata remains visible in the changed-file list and text diff marker.
- Each goal must sweep every changed path through completed full or selected diffs, or equivalent complete source at the appropriate revision, then investigate relevant functions and callers. `read_pr_diff` with `remaining: true` automatically delivers the next unread diff ranges without model-managed paths or cursors; repeat it until `done: true`. This mode cannot be combined with `paths` or `cursor`. Its calls are serialized, and already emitted or inspected ranges are omitted without crediting evidence before delivery. Existing explicit reads remain available for deeper investigation. Source-delivery context and rejection results provide compact progress and the next required call; full state snapshots are needed only for evidence recovery or detailed validation. The runtime tracks inspection; the model does not reconstruct a coverage table. Head reads or applicable diffs cover additions/modifications; base reads or diffs cover deletions and old rename paths. The host indexes the captured diff by file. Full and selected reads share those immutable file ranges, and completing one file makes its evidence usable even when another file in the same query remains unfinished. Repeated ranges add no inspection progress. Fixed source reads retain their own file and revision identity. A successful bounded native read supports a finding inside its verified returned range, but only verified whole-file reads can complete source inspection. Failed, truncated, missing, or contradictory delivery cannot certify inspection. Binary and metadata-only changes can be swept through their diff metadata without claiming binary-content review.
- The internal `submit_review` tool accepts exactly `summary`, `findings`, and `limitations`. Findings carry `evidenceRefs`, a `countercheck`, and `counterevidenceRefs` alongside their existing public fields. Proof stays private. Limitations contain `paths` and `reason`; empty paths means a goal-wide caveat. They describe informational scope or verification limits, including unavailable optional tests or external services. An intentionally unsupported feature is not itself a defect. Limitations neither establish nor prevent completion and do not block otherwise-qualified automatic approval. Valid submissions are accepted without a limitation-only correction turn. Required source, briefing, discussion, and finding-evidence checks still apply. After the initial diff scan, a path outside a goal’s scope requires no additional whole-file read. The host preserves limitations without interpreting their prose. Actual runtime or investigation failures remain incomplete or failed, retain validated findings, and cannot approve a pull request. Unfinished optional reads alone do not block completion.
- After a goal session compacts, inspection credit is kept, but every finding it then submits must cite evidence issued after the latest compaction. A finding whose only supporting evidence predates the compaction is rejected with category `freshness` and a `read_pr_diff` call for its path. Freshness-only rejections spend no validation correction and no inspection cycle, and at most two are issued per goal. After that, the submission is accepted with a limitation naming the findings whose cited code was not re-read. Retained incomplete candidates are not checked for freshness. Sessions that never compact are unaffected.
- Submission validation permits one initial failure plus five corrections, including malformed schema, invalid finding evidence, and location failures. Required source, briefing, and discussion reads and empty terminal turns have a separate investigation budget: new required source delivery or newly delivered briefing/discussion pages advance it, and five consecutive cycles without progress stop it. Total submission/empty-result cycles per goal cannot exceed `max-turns`; the SDK turn limit and cancellation still apply. On an inspection stop, a valid latest candidate is retained as incomplete even with zero findings. A malformed replacement retains only its independently valid findings; withdrawn or older findings cannot return. Acceptance retains bounded finalization and required MCP checks. `repairAttempts` now counts validation corrections; separate counters identify inspection continuations and no-progress cycles.
- The action writes the full secret-redacted system prompt, `/goal`, review, continuation, and repair user prompts, assistant text, and internal review-output validation errors to the GitHub Actions log. Long messages use numbered chunks so the redacted content remains reconstructable. Session initialization and completion, one-minute heartbeats, last SDK activity, goal iterations and reasons, turn results, repairs, five-minute stall detection, interruption and continuation, and automatic compaction attempts and boundaries are logged explicitly with bounded lifecycle details. Logs and replay results also include submission/repair counts, rejection categories, evidence-reference counts, and termination reasons; these diagnostics are excluded from public reviews. Provider, session, configured external MCP, and ordinary successful tool results remain bounded previews. Context file tool results log an omission marker instead of page contents; hidden model reasoning is not logged.
- Findings use four severities: Critical for credible immediate compromise, irreversible data loss, or broad outage; High for serious impact on a reachable path; Moderate for bounded impact or a less likely trigger; and Low for a limited-impact but actionable defect. Informational observations, style preferences, and nits are omitted.
- Interactive findings must cite a participating added line in the pull request diff. A missing or invalid anchor rejects the complete goal submission for same-session repair instead of moving the finding into the review body or attaching it to an unrelated line. Findings are sorted by severity, deduplicated across goals, and limited to the 25 highest-priority inline comments. Additional findings are omitted from the pull request review but retained in the workflow summary and diagnostics. Each published comment includes a severity marker, short impact and fix, and a default-collapsed agent prompt generated from the verified finding location.
- Public reviews never include review prompts, model summaries, raw goal errors, or finding provenance. A complete review with no findings posts a friendly success message followed by collapsed review coverage, review limitations when present, and token usage. Each limitation lists its check number, changed paths or Whole check, and reason. The shared limitations section displays at most 20 complete entries within 10,000 UTF-8 bytes; omitted entries remain in the workflow logs. A partial review reports the completed-check count, numbered incomplete checks, and host-derived reasons such as turn exhaustion or unread-path counts. Informational limitations are separate from these failure reasons. Every generated review result is written once to the Actions summary, including normal complete and partial PR-posting runs. The summary includes the same collapsed sections and bounded unread-path details; full secret-redacted diagnostics remain in the GitHub Actions log.
- With `review-deadline-minutes`, the deadline is measured from action start, so it includes capture, stale-thread resolution, and shared discovery. Each goal receives one wrap-up cue `min(5 minutes, half the deadline)` before the stop, at its next tool batch. At the deadline every goal session stops: an accepted submission stays complete, a candidate rejected only for unread paths is kept as incomplete, and anything else fails. Goals still queued at the deadline do not start. Stopped goals appear under "Incomplete checks" as "Configured review deadline reached"; the action still fails when any goal is incomplete and posts no review when every goal fails. Discovery keeps its ten-minute deadline and stale-thread verifiers keep five minutes. Workflow cancellation still publishes nothing. The deadline is not part of the duplicate-review marker.
- With `verify-findings: true`, each of up to 25 located findings that would be published (the inline findings in interactive mode, located findings in summary-only mode) is checked by a new read-only session that sees only that finding and the current head, not the goal prompt, other findings, the conversation, or external MCP servers. The verifier tries to disprove the finding and submits `confirmed`, `refuted`, or `uncertain` with a confidence. A `refuted` verdict is accepted only after a successful read of the cited file with confidence `high`. Only a completed high-confidence refutation withholds a finding; confirmed, uncertain, lower-confidence, failed, timed-out, provider-error, and unstarted verifications all publish the finding unchanged. Verifiers run in batches of five with five minutes each, and the phase stops starting batches after ten minutes. Withheld findings are absent from the review, which notes how many were withheld, and are listed with the verifier's redacted rationale in a collapsed run-summary section. With `auto-approve: true`, a withheld Moderate or higher finding still prevents approval. Verifier token usage is added to the usage totals, and the flag is part of the duplicate-review marker.
- If required evidence cannot be finished within the model context, provider limits, or configured `max-turns`, the affected paths are reported as incomplete instead of being described as reviewed. GitHub's changed-file API still limits review metadata to 3,000 files.
- When interaction is enabled, a partial review is posted as a comment and the action fails. If every goal fails, no review is posted and the action fails.
- In summary-only mode, every finding is included in the run summary rather than split between body and inline destinations. The summary is capped below GitHub's 1 MiB per-step limit and omits only whole findings when needed.
- If GitHub rejects an approval, the action retries once as a comment review.
- Review bodies are capped at approximately 60 KB. No report artifact is uploaded.

### Diagnostics and troubleshooting

The action emits one-line, secret-redacted JSON diagnostics with the readable prefix
`[ai-pr-reviewer][component]`. Every operation has a `schema_version`, `timestamp`,
`event`, `component`, `phase`, `operation`, `purpose`, `operation_id`, and `outcome`;
terminal events also include `elapsed_ms`. The `operation_id` pairs
`operation.started` with `operation.succeeded`, `operation.finished`,
`operation.cancelled`, or `operation.skipped`, so a failed step can be located in the
action phase and correlated with its direct API call.

GitHub request diagnostics record the HTTP method, route or endpoint, expected
permission, status, response byte count, GitHub request ID, rate-limit and accepted
scope headers, pagination cursor/page metadata, and bounded GraphQL error metadata.
Bootstrap diagnostics record release/tag resolution, asset selection, checksum and
manifest verification, archive extraction, runtime launch, and cleanup. Response
bodies, request bodies, GraphQL documents, variables, authorization headers, prompt
content, and signed URL query parameters are never emitted. Error records include a
bounded stack and cause chain, with truncation markers when a diagnostic exceeds its
size limits. Logging failures are swallowed and cannot change the action result.

For a failed run, search the workflow log for the matching `operation.finished` or
`operation.cancelled` event, then use its `operation`, `purpose`, `status`,
`request_id`, and `required_permission` fields to distinguish an API authorization,
rate-limit, response-shape, network, cancellation, or local validation failure.

## Security and release model

The action is compiled TypeScript and runs on Node 24 or newer. It does not use Docker. Reference the action with an exact stable or release-candidate tag such as `v1.0.0` or `v1.0.1-rc.0` for reproducible behavior, or use a major alias such as `v1` or `v1-prerelease` to receive the latest stable or prerelease release in that major line. Branches and commit SHAs are not supported. Major aliases are annotated, moving Git tags with no GitHub Release of their own; the bootstrap resolves each alias to its exact compatible release before downloading and verifying the platform runtime. Supported bundles are Linux glibc x64/arm64, Windows x64/arm64, and macOS x64/arm64.

The immutable-snapshot and graceful-cancellation changes are targeted for `v1.1.4-rc.0`; workflows currently pinned to `@v1-prerelease` should receive them when that prerelease becomes the alias target.

Releases are started manually from `main` through the `Release runtime bundles` workflow. Choose the `prerelease` channel with an `X.Y.Z-rc.N` version to create a GitHub prerelease, or choose the `stable` channel with an `X.Y.Z` version to promote the latest active RC. A stable release may use the RC's base version or advance to the next minor or major version with lower components reset, provided it is also a valid next version after the previous stable release. For example, `v1.1.9-rc.2` may promote directly to `v1.2.0` after `v1.1.8`, without publishing `v1.1.9` or `v1.2.0-rc.0`. The initial release must still promote `v1.0.0-rc.N` to `v1.0.0`.

Stable promotion requires that RC tag to be an ancestor and preserves its runtime source, action metadata, dependencies, and build configuration. Only the release workflow, release validator and source verifier, bootstrap version helper and its generated file, their tests, and this README may differ; the verifier lists the exact permitted paths. Stable releases reuse all six RC archives and checksums byte for byte, including their original manifest tags and source commit. The bootstrap accepts those manifests for the permitted stable promotion targets. Published versions are never replaced, RC numbers cannot be skipped, each stable version requires an RC, and a new patch, minor, or major line advances exactly one component while resetting lower components.

Intermediate GitHub Actions artifacts used to assemble a prerelease are retained for one day. They are separate from the assets attached to a published GitHub Release, which remain available under the release. Standard GitHub-hosted runner minutes are free for public repositories, but Actions artifact storage is still subject to the repository owner's GitHub plan and billing, so it should not be assumed to have zero cost.

The workflow creates and verifies the exact Git tag before publishing its release, so it cannot attach built assets to a racing tag at another commit. After the exact release is published, a separate idempotent job updates `vN` for stable releases or `vN-prerelease` for prereleases to an annotated tag that records the exact release tag. If alias publication fails, the exact release remains usable and the alias job can be rerun. If exact publication fails after tag creation, the orphan tag deliberately blocks retries until an administrator inspects and removes it.

For example, dispatch a prerelease from `main` with:

```bash
gh workflow run release.yml \
  --repo markhuangai/ai-pr-reviewer \
  --ref main \
  -f channel=prerelease \
  -f version=1.0.0-rc.0
```

The lockfile and release workflow enforce the project's supply-chain policy:

- every locked npm dependency must be at least 168 hours old before installation, except for a documented, approved security exception;
- exact lockfile versions, integrity hashes, npm signature checks, lifecycle-script disabling, and no runtime package installation;
- `npm audit --audit-level=high` blocks vulnerable releases;
- consumers may pin exact immutable action release tags for reproducibility or choose a documented major alias for automatic updates;
- a candidate with a vulnerable dependency is not promoted while its fix is younger than seven days unless that fix has an approved security exception.

Approved temporary exception: `body-parser@2.4.0` may complete quarantine early to fix [GHSA-27r3-jxmh-p828](https://github.com/advisories/GHSA-27r3-jxmh-p828). The shared CI and release age checker requires its exact pinned integrity hash and npm publication timestamp (`2026-10-22T11:39:38.614Z`) and logs each use. The exception becomes inactive when the normal quarantine clears on October 29, 2026 at 11:39:38.614 UTC. All other package ages, integrity checks, npm signatures, and vulnerability audits remain required.

CI also runs CodeQL JavaScript/TypeScript analysis for pull requests targeting `main` and pushes to `main`. The CodeQL job scans without installing dependencies or executing project build scripts.

Secrets are passed to the AI SDK only through its authentication environment variables. The Claude reviewer subprocess receives no GitHub PAT, GitHub token, or action runtime token, and its built-in tools are read-only; the parent action process retains the PAT for GitHub API calls and the isolated cross-repository fetch.

## Development

Node 24+, npm 12, and Git 2.43+ are required. Dependencies must be installed with lifecycle scripts disabled:

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm run test:coverage
npm run build
npm run bundle:bootstrap
```

### Troubleshoot inspection and recovery

The Action emits secret-redacted, structured `diagnostic` events for each goal by default. Large host records use numbered chunks and can be reassembled without the truncation applied to ordinary tool previews. These events contain metadata rather than source bodies or external MCP response contents.

1. Find `review-result` for the goal’s status, exact missing paths, declared limitations, elapsed time, and termination. Review completeness and SDK token-accounting completeness are separate fields. If the process stopped before a final record, use the last session heartbeat and workflow termination message.
2. Inspect `submission-decision` for continued inspection or rejected validation, categories, remaining corrections, and remaining inspection cycles. `validation-exhausted`, `inspection-stalled`, and `recovery-limit` identify distinct stop conditions.
3. Follow `source-delivery` by query and tool-call ID. It records the fixed snapshot, file ranges, newly observed/repeated bytes, and newly completed paths. Byte counters measure fixed source delivery; duplicate SDK observations do not charge progress again.
4. Use `recovery-decision` to see the exact next calls selected by the host and active reads left optional. Its snapshot includes the missing paths and both budgets; a large global cursor can remain optional when a selected diff is cheaper.

Local regression tests establish runtime behavior and diagnostic correctness. Completion and finding accuracy with a live model still require production validation after a prerelease.

### Replay a frozen review case

The replay CLI runs the normal review runner against an exact local pull request snapshot and writes redacted JSON results outside the checkout. It requires a pristine checkout whose `HEAD` matches the case's `headSha` and whose Git objects include its `baseSha`. The output path must be new and outside that checkout. It does not switch branches or call GitHub's publication API. Labels live in a top-level `labels` field and are recorded with the result; they are never sent to the reviewer.

`replay:review` compiles its runtime in the system temporary directory and removes that build when it finishes or fails. The temporary directory must resolve outside the selected checkout. The pristine check still rejects every unrelated ignored or untracked file, including `node_modules` and existing `build-replay` output. For self-replay, keep dependencies in a parent directory outside the checkout so Node and TypeScript can resolve them without dirtying it. The standalone `build:replay` command still writes to `build-replay` for development.

Replay output uses **version 2**: goals include host-owned `inspection` and submissions include `limitations` instead of the old assessment. Case input remains **version 1**. Set `config.verifyFindings` to `true` to run finding verification during replay; the output then gains a `verification` array with each verified finding's `path`, `line`, `title`, `verdict`, `confidence`, and `withheld`. The scorer ignores that field.

Set `AI_PR_REVIEWER_SECRET` for the model credential. Claude replay also accepts `ANTHROPIC_API_KEY`. Old cases default to Claude. For Codex, set `config.executor` to `codex` and provide the proxy URL through `AI_PR_REVIEWER_BASE_URL` or `config.aiBaseUrl`; neither an Anthropic credential nor its endpoint is used as a fallback. The case's goals, literal model, effort, budgets, system prompt, and HTTP MCP configuration are passed to the normal runner.

```json
{
  "version": 1,
  "caseId": "example-001",
  "labels": {
    "schema": "ai-pr-reviewer.labels.v1",
    "findings": [
      { "id": "timeout-not-forwarded", "path": "src/client.ts", "line": 42, "verdict": "valid" }
    ]
  },
  "context": {
    "repository": "owner/repository",
    "owner": "owner",
    "name": "repository",
    "number": 123,
    "baseSha": "<full-base-sha>",
    "headSha": "<full-head-sha>",
    "baseRef": "main",
    "title": "Example change",
    "htmlUrl": "https://github.com/owner/repository/pull/123"
  },
  "config": {
    "model": "consumer-model-id",
    "reviewPrompts": [{ "prompt": "Review for reachable correctness defects." }],
    "parallelCount": 1,
    "maxTurns": 40,
    "mcpServers": {}
  }
}
```

Run it with an existing output directory outside the checkout:

```bash
npm run replay:review -- --case /data/cases/example-001.json --checkout /tmp/example-001 --output /data/results/example-001.json
```

Replay cases should preserve production inputs and reviewer-visible context. Do not add expected findings, labels, or evaluation notes to `config.reviewPrompts`, the PR body, conversation, or repository contents.

#### Score replay results

Labels use the `ai-pr-reviewer.labels.v1` schema in the case's `labels` field. Unknown keys are rejected.

| Field                | Rule                                                          |
| -------------------- | ------------------------------------------------------------- |
| `schema`             | Exactly `ai-pr-reviewer.labels.v1`                            |
| `findings`           | 0 to 500 entries                                              |
| `findings[].id`      | Non-empty and unique within the case                          |
| `findings[].path`    | Non-empty repository path                                     |
| `findings[].line`    | Positive integer                                              |
| `findings[].endLine` | Optional; at least `line`                                     |
| `findings[].verdict` | `valid`, `false_positive`, or `not_actionable`                |
| `findings[].source`  | Optional, at most 500 characters, such as a review-thread URL |

Owner replies on the action's review threads map to verdicts: `False positive:` is `false_positive`; `Not actionable for this PR:` is `not_actionable`; `Fixed in <sha>:` and `Valid but non-blocking:` are `valid`.

```bash
npm run replay:score -- --results /data/results --results /data/extra/case-7.json --output /data/score.json
```

Each `--results` names a version 2 replay output or a directory whose top-level `*.json` files are read in name order. The command writes JSON to a new `--output` path, refuses to overwrite an existing one, and prints a Markdown table. A replay finding matches a label when both have the same path and their line ranges are at most two lines apart; matching is one to one, labels are taken in file order, and each takes the nearest unmatched finding (lower line first, then title). Findings without both `path` and `line` are never matched.

Each case row reports `valid.found` of `valid.expected`, the false-positive and not-actionable labels that reappeared, every match with its label id and finding title for spot checks, and the unlabelled findings. The aggregate excludes runs where every goal failed (`failedRuns`) and lists result files without labels under `unscored`. It reports `recall`, `rejectedReproductionRate`, and precision only as a range: `precisionLowerBound` counts unlabelled findings as wrong and `precisionUpperBound` counts them as right. Ratios with a zero denominator are `null`. A missing path, invalid JSON, a non-version-2 output, or invalid labels exits 1 and names the file.

Replay cases and results can contain private repository content. Keep cases built from private repositories outside this repository.

`npm run test:codex-proxies` requires Docker and runs complete native reviews through pinned CLIProxyAPI v8.0.27 and LiteLLM v1.105.0 containers against a controlled upstream. It checks reasoning effort and tool history at that upstream, then removes its own containers and temporary configuration. Normal PR CI runs this acceptance gate alongside native process and existing Claude regressions. Native tests use Codex's bundled model metadata and exercise automatic compaction with controlled upstream token usage.

When the Docker daemon runs outside the test process's network, set `AI_PR_REVIEWER_PROXY_TEST_DOCKER_HOST` to the reachable daemon host and `AI_PR_REVIEWER_PROXY_TEST_UPSTREAM_HOST` to the test process's reachable host. These affect test fixtures only. Configuration is copied through Docker's API so it does not depend on shared host paths.

Repository CI and release jobs run on GitHub-hosted `ubuntu-latest` runners. RC releases use npm's target OS and CPU selection to package Claude and Codex's prebuilt native dependencies for all six supported platforms. Manifests retain the Claude SDK/CLI fields and add `codexCliVersion`. Stable releases promote the latest active RC archives byte for byte after runtime source verification, including direct promotion to an allowed minor or major version. No container build is required for the consumer action.

## License

MIT
