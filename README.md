<div align="center">
  <img src="./assets/logo.svg" alt="RevGraph Logo" width="112" height="112" />
  <h1>RevGraph</h1>
  <p><strong>Zero-build, dependency-graph-aware code review CLI &amp; Agent Skill for coding agents.</strong></p>

  <p>
    <a href="https://www.npmjs.com/package/revgraph"><img src="https://img.shields.io/npm/v/revgraph?color=cb3837&label=npm" alt="npm version" /></a>
    <a href="https://github.com/allenxu09/RevGraph/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white" alt="Node.js >= 20" /></a>
    <a href="https://github.com/allenxu09/RevGraph"><img src="https://img.shields.io/badge/dependencies-0-brightgreen" alt="Zero Dependencies" /></a>
    <a href="https://github.com/allenxu09/RevGraph/stargazers"><img src="https://img.shields.io/github/stars/allenxu09/RevGraph?style=flat" alt="GitHub Stars" /></a>
  </p>

  <p>
    <strong>English</strong> · <a href="./README.zh-CN.md">中文文档</a>
  </p>

  <p>
    <img src="./assets/showcase.png" alt="RevGraph pack output on farion1231/cc-switch commit dbc7eb713" width="100%" />
  </p>
  <p>
    <sub>Real output from <code>revgraph pack -c dbc7eb713</code> on <a href="https://github.com/farion1231/cc-switch"><code>farion1231/cc-switch</code></a> (1,257 files indexed in 3.4s, 0 npm deps, 0 LLM tokens).</sub>
  </p>
</div>

---

Inspired by [alibaba/open-code-review](https://github.com/alibaba/open-code-review) Delegation Mode, `revgraph` gives your coding agent (Claude Code, Codex, Cursor, Antigravity, etc.) deterministic **dependency & blast-radius intelligence** before it reads a single line of diff — with **zero npm dependencies, zero build step, and zero extra LLM API key**.

## Why RevGraph?

Most AI code reviewers read diffs file-by-file in isolation. They miss broken callers, signature drift, cross-module impact, and review consumers before contracts.

`revgraph` splits the work cleanly:
- **Deterministic CLI (Node.js ≥ 20, zero dependencies)** computes Git diff scope, multi-language dependency graphs, 1–2 hop changed-symbol callers, pre-LLM static alerts, topological bottom-up review order, and grouped review rules.
- **Your host coding agent** performs semantic review using its existing model subscription and codebase tools.

### Key Features

- **Multi-language Dependency & Impact Graph**: Automatic `git ls-files` discovery (respects `.gitignore` and monorepos) with lightweight zero-dependency parsers for **TypeScript / JavaScript**, **Python**, **Go**, and **Rust** — plus **auto-detected Tauri IPC/event bridges** when `src-tauri/` is present.
- **Changed-Symbol & Caller Tracking**: Flags `[SIGNATURE CHANGED]` symbols and lists 1–2 hop cross-file call sites (`file:line`).
- **Automatic Bottom-Up Review Order**: Orders contracts/schemas and leaf dependencies before consumers, with tests and docs last.
- **Deterministic Pre-LLM Alerts**: Catches `BROKEN_IMPORT` (deleted files still imported), `POTENTIAL_OVERLAPPING_PR` (duplicate open PR/Draft detection), `LARGE_PR` scope warnings, declarative project guards via `rules.json` (`diff_regex` / `import_regex`), and Tauri IPC mismatches before spending a single LLM token.
- **Pre-Review Governance Triage & Premise Gate**: Optional `.revgraph/policy.md` (`--policy`) enables fast-exit 4-way verdicts (`LGTM` / `Request Changes` / `Hold` / `Redirect`) that decouple code quality from merge readiness, plus `Needs Author Verification` so unverified external assumptions are never silently dropped into `LGTM`.
- **4 Review Modes**: Local workspace (staged + unstaged + untracked), GitHub PR (`--pr <num|url>`, read-only via `gh`, extracts linked issues & overlapping open PRs, never touches your working tree), branch range (`--from..--to`), and single commit (`-c <sha>`).
- **4-Tier Composable Rules**: Built-in high-signal defaults for TS/JS, Python, Go, Rust, SQL/migrations, and CI/Shell, cleanly extended via `.revgraph/rules.json`.

## Benchmark (10 Real PRs on `farion1231/cc-switch`)

Head-to-head A/B evaluation across **10 real merged commits** (**167 changed files**, `+7,515 / -709` lines) in [`farion1231/cc-switch`](https://github.com/farion1231/cc-switch) using identical `flash` review agents ([full report & per-PR data](./docs/benchmark.md)):

| Metric | Bare Agent | RevGraph-Assisted | Impact |
|---|---:|---:|---|
| **0-Token Pre-LLM Detections** | `0` | **19 IPC · 176 sigs · 242 callers · 5 alerts** | Mapped in **2.9s avg** (0 LLM tokens, 0 FPs) |
| **Signal Precision (Anti-Noise)** | 19 findings (4 bugs + 15 nits = **21%**) | 5 findings (3 verified bugs + 2 nits = **60%**, 0 FPs) | **-73.7% fewer noisy comments** |
| **Verified Cross-File Bug Recall** | **4 / 4** (`100%`) | **3 / 4** (`75%`) | Caught all 3 Rust/security/cache bugs; missed 1 TS optional-field bug |
| **Wall-Clock Time & Tool Calls / PR** | 231.7s · 31.2 calls | **189.4s** · 41.5 calls | **-18.3% faster** (faster on **9/10 PRs**); +33% calls verifying surfaced callers |

## Used In Production

- **[cc-switch](https://github.com/farion1231/cc-switch)** — Used by the `cc-switch` team to review Tauri + Rust + TypeScript pull requests (see [examples/cc-switch.rules.json](./examples/cc-switch.rules.json) for their declarative schema-guard and layer-boundary rules).

## Quick Start

### Install as an Agent Skill (Recommended)

```bash
npx skills add allenxu09/RevGraph
```

The `skills/revgraph/` folder is completely self-contained (`SKILL.md` + `scripts/` + `references/rules.json`), so your agent can run it immediately without installing a global binary.

Then just ask your agent:
- *"Review my uncommitted changes with revgraph"*
- *"Review PR #123 using revgraph"*
- *"Review branch diff from main to HEAD"*

### Or Use as a Standalone CLI

```bash
npm install -g revgraph
# or run without global install:
npx revgraph pack
```

### CLI Commands

```bash
# Full context pack: preview + dependency graph + static alerts + grouped rules
revgraph pack
revgraph pack --pr 123
revgraph pack --from main --to HEAD
revgraph pack -c <sha>
revgraph pack -b "Refactored auth token refresh" --format json --output /tmp/pack.json

# Individual stages
revgraph preview --from main --to HEAD
revgraph graph --pr 123
revgraph rules src/auth.ts src/api.ts
```

## Customizing Rules

`revgraph` merges rules across 4 tiers (highest priority first):
1. `--rule <path>`
2. `<repo>/.revgraph/rules.json`
3. `~/.revgraph/rules.json`
4. Built-in `references/rules.json`

By default, repo/user rules **extend** built-in defaults. Set `"extends": false` to disable lower-priority layers, or `"override": true` on an individual rule to replace built-in rules for matched files.

Example `.revgraph/rules.json`:

```json
{
  "version": 1,
  "default_excludes": ["generated/**"],
  "static_alerts": [
    {
      "id": "SCHEMA_VERSION_GUARD",
      "severity": "critical",
      "patterns": ["src/db/**"],
      "diff_regex": "\\bSCHEMA_VERSION\\b",
      "message": "Schema version changed — verify forward-only migration safety."
    }
  ],
  "rules": [
    {
      "id": "payments",
      "name": "Payment & Billing",
      "patterns": ["src/billing/**"],
      "checklist": [
        "Verify idempotency keys on all external payment API calls.",
        "Ensure amounts use integer minor units, never floating-point arithmetic."
      ]
    }
  ]
}
```

See [examples/cc-switch.rules.json](./examples/cc-switch.rules.json) for a full real-world Tauri + Rust + TypeScript project configuration.

## Requirements & Testing

- Node.js `>= 20`
- Git
- Optional: GitHub CLI (`gh`) for `--pr <num|url>` mode

```bash
npm test
```

## License

MIT
