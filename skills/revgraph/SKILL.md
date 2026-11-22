---
name: revgraph
description: >
  Zero-build, dependency-graph-aware code and PR review workflow for coding
  agents (inspired by alibaba/open-code-review Delegation Mode). Use whenever
  the user asks to review a GitHub PR (number or URL), branch diff, commit, or
  local workspace changes. Deterministically computes file scope, multi-language
  dependency graphs (TS/JS, Python, Go, Rust + auto-detected Tauri IPC), 1-2 hop
  changed-symbol callers, bottom-up review order, static alerts, and grouped
  rules before the host agent performs high-signal semantic review.
license: MIT
compatibility: >
  Requires Node.js >= 20 and Git. Optional `gh` CLI for `--pr <num|url>` mode.
  Zero build step, zero npm dependencies, zero separate LLM API key — the host
  coding agent performs all semantic reasoning using its own model and tools.
metadata:
  version: "0.1.0"
  inspired_by: https://github.com/alibaba/open-code-review
---

# revgraph — Dependency-Graph Code Review Workflow

A lightweight, cross-agent code review skill that separates deterministic engineering from LLM reasoning:

- **Deterministic CLI (`scripts/cli.mjs`)** handles Git diff scoping, file filtering, repository dependency graph indexing (TS/JS, Python, Go, Rust, plus auto-detected Tauri IPC), 1–2 hop changed-symbol caller lookup, pre-LLM static alerts, topological bottom-up review ordering, and grouped rule resolution.
- **Host Coding Agent (you)** performs semantic code review using the context pack, diffs, and repository read tools — no separate LLM endpoint or binary required.

## Workflow

### Step 1: Generate the Review Pack (1 Command)

Invoke the CLI bundled in this skill directory (`<skill-dir>/scripts/cli.mjs`), or `revgraph` directly if installed in `$PATH`:

```bash
node <skill-dir>/scripts/cli.mjs pack [target-flags] --format markdown
```

**Target flags by scenario:**

| User Intent | Command |
|-------------|---------|
| Review local uncommitted changes | `pack` |
| Review GitHub PR #123 or URL | `pack --pr 123` |
| Review feature branch vs main | `pack --from main --to HEAD` |
| Review a single commit | `pack -c <sha>` |
| Pass business/requirement context | Append `-b "context"` or `-B /path/to/spec.md` |
| Machine-readable JSON output | Append `--format json` |
| Large PR (avoid stdout truncation) | Append `--output /tmp/revgraph-pack.md` and read the file |

> **Notes:**
> - `--pr <N>` fetches `pull/<N>/head` into Git objects without running `git checkout` and NEVER modifies the working tree.
> - `--background-file` enforces a 1 MiB / 8000-character limit. If rejected, summarize the spec (preserving requirements and constraints) and retry with `-b` instead of silently truncating.
> - Individual subcommands (`preview`, `graph`, `rules`) are also available when only one stage is needed.

### Step 2: Study Static Alerts & Dependency Graph FIRST

Before reading any diff, inspect Sections 2 and 3 of the pack:

1. **Deterministic Static Alerts**: Verify every `BROKEN_IMPORT`, declarative project rule alert, or auto-detected Tauri IPC alert (`UNREGISTERED_TAURI_COMMAND`, `ORPHAN_TAURI_INVOKE`, `TAURI_IPC_ARG_MISMATCH`) directly in the code.
2. **Mermaid Dependency Graph**: Identify high blast-radius files, cross-module edges, and IPC bridges.
3. **Recommended Review Order**: Follow the bottom-up table order (contracts/schemas → leaf dependencies → consumers → tests → docs) so you understand invariants before reviewing callers.

### Step 3: Review Every File with Graph-Guided Context

Maintain a mandatory checklist of every entry in `reviewable_files` using `(path, status)` as identity (workspace mode can report the same path twice when a staged deletion is recreated untracked). Every file MUST end as `reviewed` or `skipped` (with a concrete reason).

For each file in Recommended Review Order:

1. **Fetch its diff** using the exact `git --no-pager` command in Section 4 (never silently truncate; for huge diffs, redirect with `--output=/tmp/...` and read in chunks, then delete the temp file).
2. **Apply its matched Rule Group** from Section 5.
3. **Follow Dependency Graph edges** whenever:
   - A symbol is marked **`[SIGNATURE CHANGED]`** → inspect the listed `callers` (`file:line`) to verify argument order, types, nullability, and error handling still match.
   - A cross-language bridge (e.g. Tauri `invoke` / `event`) changed → inspect both sides of the bridge.
   - A high-blast-radius file changed → read surrounding context (`git --no-pager show <head_git_ref>:<path>` for non-checked-out PR/range/commit targets, or direct file read for workspace mode).
4. Mark the file `reviewed` (or `skipped: <reason>`). Do not stop after finding the first bug; complete all files.

### Step 4: Precision Filtering (Anti-Noise Gate)

Audit every candidate finding before reporting:

- **Confidence Score (0–100)**: Assign each finding a confidence score. **Silently drop anything below 80.**
- **Concrete Failure Scenario**: Explain *how* the defect triggers (runtime crash, wrong data, security exploit, data loss, broken contract, race condition). Drop speculative "what if" worries.
- **No Linter/Formatter Noise**: Skip formatting, import sorting, style preferences, or issues caught by typecheckers and linters.
- **Nit Cap**: Cap `Nit` findings at **5** (summarize extras as `+N similar nits`).
- **Verify against Target Snapshot**: For `--pr`, `--from..--to`, or `-c`, verify line numbers against `<head_git_ref>`, not a stale working tree.

### Step 5: Report Format

Respond concisely in the user's language (e.g., Chinese if the user wrote Chinese):

```markdown
## Code Review Summary

- **Target**: <PR # / branch range / commit / workspace>
- **Coverage**: X/Y files reviewed (Z skipped: <reasons if any>) | 100% accounted
- **Blast Radius & Graph Highlights**: <1–3 bullets on key dependency impact>

### Critical / Blocking
- **`path/to/file.ts:42`** `[bug | security | contract | concurrency]` `[confidence: 95]`
  - **Impact Path**: `caller.ts:18` → `target.ts:42` (when cross-file)
  - **Failure Scenario**: Concrete explanation of what breaks and why.
  - **Fix**: Specific actionable fix.

### Important
...

### Nit (max 5)
...
```

- If only `Nit` items remain, lead with: **`No blocking issues.`**
- If nothing material is wrong, output **`LGTM`** explicitly (with coverage + brief blast-radius confirmation) and stop.
- Never post GitHub PR approvals/comments or push commits unless the user explicitly asks.

### Step 6: Fix Mode (Opt-In Only)

- **Default**: Review only — NEVER edit repository files.
- If the user explicitly asks to **"review and fix"**, apply `Critical` and `Important` fixes directly, re-run relevant checks/tests, and summarize the changes.

## Customizing Rules

Rules merge across 4 priority tiers (highest first):
1. `--rule <path>`
2. `<repo>/.revgraph/rules.json`
3. `~/.revgraph/rules.json`
4. Built-in `references/rules.json`

User/repo configs extend built-in defaults by default. Set `"extends": false` at the top level to disable built-in defaults, or `"override": true` on an individual rule to replace built-in rules for files matching its patterns.
