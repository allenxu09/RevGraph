# RevGraph 10-PR Benchmark (`farion1231/cc-switch`)

A reproducible, head-to-head evaluation comparing **Bare Agent Review** vs. **RevGraph-Assisted Review** across **10 real merged commits** from [`farion1231/cc-switch`](https://github.com/farion1231/cc-switch) (a Tauri v2 + Rust + TypeScript + SQLite desktop codebase averaging **1,293 source files**).

## Methodology & Fairness Controls

- **Target Corpus**: 10 real merged commits spanning cross-language Tauri IPC changes, SQLite schema migrations (`SCHEMA_VERSION`), security hardening, async IPC cancellation, Linux keychain integration, and dead-code deletion (**167 changed files**, `+7,515 / -709` lines).
- **Same Underlying Model**: Both arms ran in parallel using identical read-only `flash` review subagents on the same repository snapshot (`cc-switch` commit `<sha>`).
- **Bare Agent Arm**: Given only the repository path and commit SHA. No `revgraph` CLI output or checklist hints; explored diffs and callers via `git show`, `git grep`, and file reads.
- **RevGraph-Assisted Arm**: Given the pre-generated `revgraph pack` Markdown context (`.md`) using [`examples/cc-switch.rules.json`](../examples/cc-switch.rules.json) and following [`skills/revgraph/SKILL.md`](../skills/revgraph/SKILL.md) (Pre-LLM alerts + dependency graph + `[SIGNATURE CHANGED]` callers + `<80` confidence anti-noise gate).
- **Tool Call Accounting**: Counted directly from each run's execution transcript (excluding internal reply plumbing), adding `+1` to the RevGraph arm for running `revgraph pack`.
- **Verification**: Every reported `important`/`critical` bug and cross-file claim was manually verified against the actual commit source in `cc-switch`.

## Headline Results (4 Core Metrics)

| Metric | Bare Agent | RevGraph-Assisted | Delta / Takeaway |
|---|---:|---:|---|
| **0-Token Pre-LLM Detections** | `0` | **19 IPC bridges · 176 sig changes · 242 callers · 5 static alerts** | Mapped deterministically in **2.9s avg** (0 LLM tokens, 0 false-positive alerts) |
| **Signal Precision (Noise Reduction)** | 19 findings (4 bugs + 15 nits = **21% bug ratio**) | 5 findings (3 verified bugs + 2 nits = **60% bug ratio**, 0 FPs) | **-73.7% fewer noisy comments** via confidence `>= 80` gate |
| **Verified Cross-File Bug Recall** | **4 / 4** (`100%`) | **3 / 4** (`75%`) | Caught all 3 Rust/security/cache bugs; missed 1 TS optional-field bug (`useToolManagement.ts:752`) |
| **Wall-Clock Time & Tool Calls / PR** | 231.7s · 31.2 calls (7.2 grep) | **189.4s** · 41.5 calls (8.7 grep) | **-18.3% faster** (faster on **9/10 PRs**); +33% calls verifying surfaced caller sites |

### Honest Takeaways & Trade-offs

1. **Faster wall-clock reviews without blind hunting**: Even though RevGraph runs made more total small tool calls (`41.5` vs `31.2`) because the pack handed the model 242 explicit caller sites and a mandatory 100% file checklist, wall-clock latency dropped **18.3%** (`231.7s` → `189.4s`, faster on 9/10 PRs) because the agent knew which files and symbols to inspect immediately.
2. **Dramatically higher signal-to-noise ratio**: Bare reviews emitted **15 minor nits** across 10 PRs (up to 4 nits on a single PR). RevGraph cut total output from **19 → 5 findings (-73.7%)** with **0 false positives** while catching the same critical/important Rust security & caching bugs (even pinpointing `proxy/server.rs:131` directly on `dce5608be`).
3. **Why RevGraph missed 1 of 4 bugs (`2ccbfe2b3`)**: On `2ccbfe2b3`, `handleDiagnoseAll` in `useToolManagement.ts:752` overwrote `installReports` with `ToolInstallationReport` (missing `is_wsl`), while `ToolInstallationOverview` already typed `is_wsl?: boolean` prior to the commit. Because the TypeScript interface line itself was untouched, `revgraph` did not flag a signature change there, and the `<80` confidence filter dropped the borderline UI-state observation.
4. **Dogfooding fix unlocked by this benchmark**: Running `revgraph` on `2ccbfe2b3` exposed a bug where Rust parameter attributes like `#[allow(non_snake_case)]` truncated `#[tauri::command]` parameter regex matching (causing 10 false-positive `TAURI_IPC_ARG_MISMATCH` alerts). Fixing that with balanced-parenthesis parsing + touched-line scoping dropped false-positive static alerts across all 10 PRs to **0**.

## Per-PR Deterministic & A/B Breakdown

| Commit | Summary | Files (+ins/-del) | Pre-LLM Pack (ms · IPC · Sig/Callers · Alerts) | Bare (Calls · Time · Findings) | RevGraph (Calls · Time · Findings) |
|---|---|---:|---|---|---|
| `dbc7eb713` | `feat(skills): support GitLab skill repositories` | 26 (`+962/-107`) | 3,428ms · 1 IPC · 15/39 · `SCHEMA_VERSION_MODIFIED`, `LARGE_PR` | 35 · 263s · 5 (1 bug + 4 nit) | 34 · 255s · 1 (same `:443` bug) |
| `ef9467ad2` | `feat(skills): read private skill repos with per-host tokens` | 25 (`+1736/-60`) | 3,072ms · 4 IPC · 34/47 · `LARGE_PR` | 36 · 277s · 2 (1 bug + 1 nit) | 44 · 221s · 2 (same epoch bug + 1 nit) |
| `2372b1134` | `perf(sessions): cancel obsolete content searches (#9896)` | 10 (`+923/-19`) | 2,745ms · 2 IPC · 26/11 · — | 27 · 249s · 1 (nit) | 35 · 191s · 0 (clean) |
| `2ccbfe2b3` | `fix(apps): show install status before version checks (#9886)` | 7 (`+328/-87`) | 2,652ms · 2 IPC · 12/25 · — | 44 · 252s · 3 (1 `is_wsl` bug + 2 nit) | 52 · 229s · 0 *(missed `is_wsl`)* |
| `a87c79bdb` | `feat(sync): let S3 users clear saved config (#9590)` | 16 (`+289/-26`) | 2,786ms · 3 IPC · 6/5 · — | 31 · 194s · 0 | 39 · 119s · 0 |
| `f670f9959` | `feat(settings): add IP diagnostics (#9449)` | 21 (`+1269/-11`) | 3,161ms · 2 IPC · 26/28 · `LARGE_PR` | 17 · 154s · 1 (nit) | 29 · 124s · 0 |
| `25c2e6b5e` | `feat(agy): Antigravity switching on Linux (#9774)` | 21 (`+462/-40`) | 2,788ms · 1 IPC · 16/52 · `LARGE_PR` | 37 · 274s · 2 (nits) | 43 · 193s · 0 |
| `fea70d7b6` | `fix(tray): managed official accounts in subtitles (#9863)` | 16 (`+934/-28`) | 2,744ms · 4 IPC · 27/30 · — | 36 · 276s · 2 (nits) | 79 · 280s · 1 (nit) |
| `dce5608be` | `fix(security): harden usage_script SSRF/injection (#9829)` | 8 (`+611/-39`) | 2,838ms · 0 IPC · 14/5 · — | 29 · 233s · 3 (1 sec bug + 2 nit) | 32 · 189s · 1 (exact `server.rs:131` sec bug) |
| `906189c3d` | `chore: delete dead proxy models & TS exports (#9624)` | 17 (`+1/-292`) | 2,845ms · 0 IPC · 0/0 · 0 `BROKEN_IMPORT` | 20 · 145s · 0 | 28 · 93s · 0 |

### Verified High-Signal Bugs Across the Corpus

1. **`dbc7eb713` — `src-tauri/src/services/skill.rs:3907`**: `is_valid_gitlab_host` accepted `:443`, leading-zero ports, and ports `> 65535`, whereas `build_archive_url` compared `url::Url::parse(...).as_str()` (which strips default `:443` / leading zeros) against raw `origin`, failing archive downloads with `INVALID_REPO_REF`. *(Caught by both arms; labeled `important` by Bare and `nit` conf 90 by RevGraph.)*
2. **`ef9467ad2` — `src-tauri/src/services/skill.rs:3518`**: `fetch_repo_skills_cached` inserted fetched skills into `discovery_cache` without verifying `credential_epoch`, allowing an in-flight download under a deleted/rotated token to repopulate cache after `forget_platform` cleared it. *(Caught by both arms as `important`.)*
3. **`2ccbfe2b3` — `src/components/apps/useToolManagement.ts:752`**: `handleDiagnoseAll` and `diagnoseToolSilently` overwrote `installReports` with `ToolInstallationReport` objects lacking `is_wsl`, causing `AppsPage.tsx:219` to misclassify WSL tools when version probing lagged. *(Caught by Bare; missed by RevGraph.)*
4. **`dce5608be` — `src-tauri/src/proxy/server.rs:131`**: `ProxyServer::start` registered raw `self.config.listen_address` (`"localhost"` or whitespace-padded strings) instead of `local_addr.ip()`, allowing `usage_script` `reject_self_forwarding` to fail `IpAddr::parse` and bypass self-forwarding protection. *(Caught by both arms as `important` security bug; RevGraph flagged exact registration line `131`.)*

## Reproduce the Deterministic Pass

```bash
git clone https://github.com/farion1231/cc-switch /tmp/cc-switch
for sha in dbc7eb713 ef9467ad2 2372b1134 2ccbfe2b3 a87c79bdb f670f9959 25c2e6b5e fea70d7b6 dce5608be 906189c3d; do
  npx revgraph pack -c "$sha" --repo /tmp/cc-switch --rule ./examples/cc-switch.rules.json --format json
done
```
