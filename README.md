# <img src="./assets/logo.svg" alt="" width="32" height="32" /> RevGraph

[简体中文](./README.zh-CN.md) · [npm](https://www.npmjs.com/package/revgraph) · [MIT](./LICENSE)

RevGraph shows your coding agent which files to check **outside the diff**.
The CLI maps dependencies and call sites. The [review skill](./skills/revgraph/SKILL.md) guides the agent through the changed behavior and its callers.

![The total function now requires tax. Checkout passes it, but receipt.ts still calls total(net).](./assets/showcase.svg)

In this [test case](./test/revgraph.test.mjs), only `pricing.ts` and `checkout.ts` changed.
RevGraph points to `receipt.ts:3` so the reviewer can check the missing argument.

## Get started

Requires Node.js 20+ and Git. For GitHub PRs, sign in with `gh`. No build, runtime packages or additional model key are required.

```sh
npx skills add allenxu09/RevGraph
```

Ask your agent to “Review PR #123 with RevGraph” or “Check my local changes for broken callers.”

To use the CLI directly, run `npx revgraph pack` for the published version. For the latest repository changes, run the bundled CLI from this checkout.

```sh
node skills/revgraph/scripts/cli.mjs pack --repo /path/to/project
```

## What the reviewer sees

1. **Scope.** A breakdown of changed code, tests, documentation, CI and other files. PRs include check results, mergeability, linked issue states when available, and possible overlaps with open PRs or drafts.
2. **Impact.** A Mermaid graph, changed signatures, callers up to two hops away and up to eight unchanged files that share dependencies with edited callers. RevGraph suggests an order starting with contracts and their implementations.
3. **Evidence.** The agent checks whether the problem exists on the base, traces what the old behavior protected and compares realistic inputs. It separates new regressions, missing evidence and pre-existing issues. A policy decision stays separate from a code defect.

The parsers cover TypeScript, JavaScript, Python, Go and Rust. Tauri projects also get command and event links across TypeScript and Rust. Static alerts flag imports of deleted files, IPC mismatches and project-specific rules. Dynamic imports and indirect calls can escape the graph.

## CLI

After `npm install -g revgraph`, run these commands in the target repository.

```sh
revgraph pack                             # Staged, unstaged and untracked changes
revgraph pack --pr 123                    # Also accepts a GitHub PR URL
revgraph pack --from main --to HEAD
revgraph pack -c <sha>
revgraph pack -b "Include tax at checkout" --format json --output /tmp/review.json

revgraph preview --from main              # Scope only
revgraph graph --pr 123                   # Graph and alerts
revgraph rules src/pricing.ts             # Matched rules
```

PR mode fetches Git objects without switching branches. Check the pack's warnings if the target revision or GitHub metadata is unavailable.

## Project rules

Add `.revgraph/policy.md` for contribution requirements. RevGraph reads the first available policy from `--policy <path>`, the project or `~/.revgraph/policy.md`.

Use `.revgraph/rules.json` to add checks. This example asks the reviewer to check existing records when a schema changes.

```json
{
  "version": 1,
  "static_alerts": [
    {
      "id": "SCHEMA_VERSION_GUARD",
      "severity": "high",
      "patterns": ["src/db/**"],
      "diff_regex": "\\bSCHEMA_VERSION\\b",
      "message": "Check that existing records survive the upgrade."
    }
  ],
  "rules": [
    {
      "id": "billing",
      "patterns": ["src/billing/**"],
      "checklist": ["Can retrying a failed request charge the customer twice?"]
    }
  ]
}
```

Rules merge from [built-in defaults](./skills/revgraph/references/rules.json), `~/.revgraph/rules.json`, the project, then `--rule <path>`. Higher tiers replace matching IDs. Set `"extends": false` to discard lower tiers or `"override": true` on a rule to replace built-ins for matching files.

## Examples and evaluation

- [cc-switch project rules](./examples/cc-switch.rules.json) cover Tauri IPC, database migrations and shared configuration files.
- The [v0.2.1 evaluation](./docs/benchmark.md) compared reviews on ten merged cc-switch changes. Both approaches found the four confirmed cross-file bugs. Reviews with RevGraph averaged 188 seconds versus 232 seconds without it.

Run `npm test` in this repository to exercise the CLI. The workflow was inspired by [alibaba/open-code-review](https://github.com/alibaba/open-code-review).
