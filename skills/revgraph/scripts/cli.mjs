#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { collectReviewTarget, matchesAnyGlob } from "./git.mjs";
import { buildDependencyGraph } from "./graph.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_RULES_PATH = path.resolve(__dirname, "../references/rules.json");
const SCHEMA_VERSION = 1;
const VERSION = "0.3.0";
const MAX_BG_FILE_BYTES = 1024 * 1024;
const MAX_BG_CHARS = 8000;

function printHelp() {
  console.log(`revgraph v${VERSION} — Zero-build, dependency-graph-aware code review CLI for coding agents

Usage:
  revgraph <command> [options]

Commands:
  pack                Run preview + dependency graph + grouped rules in one shot (Recommended)
  preview             Determine review mode, refs, reviewable & excluded files
  graph               Build dependency graph, changed-symbol callers & deterministic static checks
  rules [paths...]    Resolve matched review rules grouped by rule set

Target Options (mutually exclusive; default = workspace changes):
  --pr <num|url>      Review a GitHub PR via gh CLI (read-only, never modifies working tree)
  --from <ref>        Base ref for branch/range comparison
  --to <ref>          Head ref for branch/range comparison (default: HEAD)
  -c, --commit <sha>  Review a single commit

Shared Options:
  --repo <path>       Repository root (default: cwd)
  --rule <path>       Custom rules.json path (highest priority; merges with defaults unless extends:false)
  --policy <path>     Custom policy.md path (governance/scope boundaries for pre-review triage)
  --no-overlap-check  Skip open-PR overlap scan in --pr mode
  --exclude <globs>   Comma-separated extra exclude patterns
  -b, --background <text>       Business/PR context note
  -B, --background-file <path>  Business context from Markdown file (max 1 MiB / 8000 chars)
  -f, --format <markdown|json>  Output format (default: markdown)
  -o, --output <path>           Write output to file instead of stdout
  -v, --version                 Print version
  -h, --help                    Show this help
`);
}

function parseArgs(argv) {
  const args = argv.slice(2);
  if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
    printHelp();
    process.exit(0);
  }
  if (args[0] === "-v" || args[0] === "--version") {
    console.log(VERSION);
    process.exit(0);
  }

  const command = args[0];
  const opts = {
    repo: process.cwd(),
    format: "markdown",
    exclude: [],
    positionals: [],
  };

  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    const next = () => {
      if (i + 1 >= args.length) throw new Error(`Missing value for flag ${a}`);
      return args[++i];
    };
    if (a === "--pr") opts.pr = next();
    else if (a === "--from") opts.from = next();
    else if (a === "--to") opts.to = next();
    else if (a === "-c" || a === "--commit") opts.commit = next();
    else if (a === "--repo") opts.repo = path.resolve(next());
    else if (a === "--rule") opts.rule = path.resolve(next());
    else if (a === "--policy") opts.policy = path.resolve(next());
    else if (a === "--no-overlap-check") opts.noOverlapCheck = true;
    else if (a === "--exclude") {
      opts.exclude.push(
        ...next()
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (a === "-b" || a === "--background") opts.background = next();
    else if (a === "-B" || a === "--background-file") opts.backgroundFile = path.resolve(next());
    else if (a === "-f" || a === "--format") opts.format = next();
    else if (a === "-o" || a === "--output") opts.output = path.resolve(next());
    else if (a.startsWith("-")) throw new Error(`Unknown flag: ${a}`);
    else opts.positionals.push(a);
  }

  if (opts.format !== "markdown" && opts.format !== "json") {
    throw new Error(`Invalid --format "${opts.format}". Expected "markdown" or "json".`);
  }

  const targetModes = [Boolean(opts.pr), Boolean(opts.commit), Boolean(opts.from || opts.to)].filter(Boolean);
  if (targetModes.length > 1) {
    throw new Error("Target flags --pr, --commit, and --from/--to are mutually exclusive.");
  }

  return { command, opts };
}

function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new Error(`Failed to parse rules file ${filePath}: ${err.message}`);
  }
}

/**
 * Resolve & merge rules across 4 priority tiers:
 *   1. --rule <path>
 *   2. <repo>/.revgraph/rules.json
 *   3. ~/.revgraph/rules.json
 *   4. built-in references/rules.json
 * User/repo configs extend built-in defaults by default; set `"extends": false` to opt out.
 */
export function loadMergedRules(repoRoot, customRulePath) {
  const builtin = fs.existsSync(DEFAULT_RULES_PATH)
    ? readJsonFile(DEFAULT_RULES_PATH)
    : { default_excludes: [], global_principles: [], static_alerts: [], rules: [] };

  const userCandidates = [
    path.join(os.homedir(), ".revgraph", "rules.json"),
    path.join(repoRoot, ".revgraph", "rules.json"),
    customRulePath,
  ].filter(Boolean);

  if (customRulePath && !fs.existsSync(customRulePath)) {
    throw new Error(`Custom rule file not found: ${customRulePath}`);
  }

  let orderedLayers = fs.existsSync(DEFAULT_RULES_PATH)
    ? [{ source: DEFAULT_RULES_PATH, data: builtin, isBuiltin: true }]
    : [];

  for (const p of userCandidates) {
    if (!fs.existsSync(p)) continue;
    const data = readJsonFile(p);
    if (data.extends === false) {
      orderedLayers = [{ source: p, data, isBuiltin: false }];
    } else {
      orderedLayers.push({ source: p, data, isBuiltin: false });
    }
  }

  const sources = orderedLayers.map((l) => l.source);

  const excludes = [];
  const principles = [];
  const alertMap = new Map();
  const ruleMap = new Map();

  for (const layer of orderedLayers) {
    const d = layer.data;
    for (const ex of d.default_excludes || d.excludes || []) {
      if (!excludes.includes(ex)) excludes.push(ex);
    }
    for (const pr of d.global_principles || []) {
      if (!principles.includes(pr)) principles.push(pr);
    }
    for (const al of d.static_alerts || []) {
      alertMap.set(al.id || `${al.file || ""}:${al.diff_regex || al.import_regex}`, al);
    }
    for (const r of d.rules || []) {
      const tagged = { ...r, _builtin: Boolean(layer.isBuiltin) };
      // Matching id replaces lower-priority rule
      ruleMap.set(r.id || r.name || JSON.stringify(r.patterns), tagged);
    }
  }

  return {
    sources,
    data: {
      default_excludes: excludes,
      global_principles: principles,
      static_alerts: Array.from(alertMap.values()),
      rules: Array.from(ruleMap.values()),
    },
  };
}

export function resolveRulesForFiles(filePaths, rulesObj) {
  const grouped = new Map();
  const rules = rulesObj.rules || [];

  for (const rel of filePaths) {
    const allMatched = rules.filter((r) => matchesAnyGlob(rel, r.patterns || []));
    const hasOverride = allMatched.some((r) => !r._builtin && r.override === true);
    const matched = hasOverride ? allMatched.filter((r) => !r._builtin) : allMatched;

    const key = matched.map((r) => r.id || r.name).join("+") || "general";
    if (!grouped.has(key)) {
      grouped.set(key, {
        group_id: key,
        rule_names: matched.map((r) => r.name || r.id),
        files: [],
        checklist: matched.flatMap((r) =>
          (r.checklist || []).map((item) => `[${r.id || r.name}] ${item}`),
        ),
      });
    }
    grouped.get(key).files.push(rel);
  }

  return {
    global_principles: rulesObj.global_principles || [],
    groups: Array.from(grouped.values()),
  };
}

function loadPolicy(repoRoot, customPolicyPath) {
  if (customPolicyPath && !fs.existsSync(customPolicyPath)) {
    throw new Error(`Custom policy file not found: ${customPolicyPath}`);
  }
  const candidates = [
    customPolicyPath,
    path.join(repoRoot, ".revgraph", "policy.md"),
    path.join(os.homedir(), ".revgraph", "policy.md"),
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return { source: p, text: fs.readFileSync(p, "utf8").trim().slice(0, MAX_BG_CHARS) };
    }
  }
  return { source: null, text: null };
}

function loadBackground(opts) {
  if (opts.backgroundFile) {
    if (!fs.existsSync(opts.backgroundFile)) {
      throw new Error(`--background-file not found: ${opts.backgroundFile}`);
    }
    const stat = fs.statSync(opts.backgroundFile);
    if (stat.size > MAX_BG_FILE_BYTES) {
      throw new Error(
        `--background-file exceeds 1 MiB limit (${stat.size} bytes). Summarize the context and retry with -b or a smaller file.`,
      );
    }
    const text = fs.readFileSync(opts.backgroundFile, "utf8").trim();
    if (text.length > MAX_BG_CHARS) {
      throw new Error(
        `--background-file exceeds ${MAX_BG_CHARS} character limit (${text.length} chars). Summarize the context and retry.`,
      );
    }
    return text;
  }
  return opts.background ? opts.background.trim() : null;
}

function sanitizeTarget(target) {
  const copy = { ...target };
  delete copy._fallbackDiffMap;
  return copy;
}

function formatMarkdown({ target, graph, rulesResult, policy, background }) {
  const out = [];
  out.push("# revgraph Review Context Pack");
  out.push("");

  if (target) {
    out.push("## 1. Target & Scope");
    out.push(`- **Mode**: \`${target.mode}\``);
    if (target.pr) {
      const stateTag = ` [${target.pr.is_draft && target.pr.state === "OPEN" ? "DRAFT" : target.pr.state}]`;
      out.push(`- **PR**: #${target.pr.number}${stateTag} — ${target.pr.title} (by \`@${target.pr.author}\`)`);
      out.push(`- **URL**: ${target.pr.url}`);
      out.push(`- **Branches**: \`${target.pr.base_ref}\` ← \`${target.pr.head_ref}\``);
      out.push(`- **Mergeable**: ${target.pr.mergeable} (${target.pr.merge_state_status})`);
      const ci = target.pr.ci_checks;
      const summary = ci?.total
        ? `${ci.passed} passed, ${ci.failed.length} failed, ${ci.pending.length} pending, ${ci.skipped} skipped, cancelled or neutral`
        : ci ? "No checks reported" : "Unavailable";
      out.push(`- **CI Checks**: ${summary}`);
      if (ci?.failed.length) out.push(`  - Failed: ${ci.failed.join(", ")}`);
      if (target.pr.labels?.length > 0) {
        out.push(`- **Labels**: ${target.pr.labels.map((l) => `\`${l}\``).join(", ")}`);
      }
      if (target.pr.additions || target.pr.deletions) {
        out.push(`- **Diff Size**: +${target.pr.additions}/-${target.pr.deletions} lines`);
      }
      const closing = target.pr.linked_issues?.closing || [];
      const referenced = target.pr.linked_issues?.referenced || [];
      if (closing.length > 0 || referenced.length > 0) {
        const parts = [];
        const label = (n) => {
          const issue = target.pr.linked_issue_details.find((d) => d.number === n);
          return issue ? `#${n} (${issue.state}${issue.state_reason ? " · " + issue.state_reason : ""})` : `#${n}`;
        };
        if (closing.length > 0) parts.push(`closing: ${closing.map(label).join(", ")}`);
        if (referenced.length > 0) parts.push(`referenced: ${referenced.map(label).join(", ")}`);
        out.push(`- **Linked Issues / PRs**: ${parts.join(" | ")} (inspect via \`gh issue view <N>\` / \`gh pr view <N>\`)`);
      }
      if (target.pr.overlapping_prs?.length > 0) {
        out.push("- **Potential Overlapping Open PRs**:");
        for (const p of target.pr.overlapping_prs) {
          const tag = p.is_draft ? " [Draft]" : "";
          out.push(`  - #${p.number}${tag} — ${p.title} _(${p.reason})_`);
        }
      }
    }
    if (target.merge_base) out.push(`- **Merge Base**: \`${target.merge_base}\``);
    if (target.head_git_ref) out.push(`- **Head Git Ref**: \`${target.head_git_ref}\``);
    if (target.commit) out.push(`- **Commit**: \`${target.commit}\``);
    out.push(
      `- **Files**: ${target.reviewable_files.length} reviewable, ${target.excluded_files.length} excluded`,
    );
    const composition = Object.entries(target.diff_composition)
      .map(([group, b]) => `${group} ${b.files} (+${b.insertions}/-${b.deletions})`);
    if (composition.length) out.push(`- **Diff Composition**: ${composition.join(" · ")}`);
    if (target.warnings.length > 0) {
      out.push(`- **Warnings**: ${target.warnings.join(" | ")}`);
    }
    out.push("");

    if (target.pr?.body) {
      out.push("### PR Description");
      out.push(target.pr.body.trim().slice(0, 4000));
      if (target.pr.body_truncated) {
        out.push("");
        out.push(`_(PR description truncated at 4000 chars; run \`gh pr view ${target.pr.number}\` for full text.)_`);
      }
      out.push("");
    }
    if (background) {
      out.push("### Background Context");
      out.push(background);
      out.push("");
    }
  }

  if (graph) {
    out.push("## 2. Deterministic Static Alerts (Pre-LLM)");
    if (graph.static_alerts.length === 0) {
      out.push("- None detected.");
    } else {
      for (const a of graph.static_alerts) {
        const loc = a.line ? `\`${a.file}:${a.line}\`` : `\`${a.file}\``;
        out.push(`- **[${a.severity.toUpperCase()} / ${a.code}]** ${loc}: ${a.message}`);
      }
    }
    out.push("");

    const tauriNote = graph.stats.tauri_detected ? ", Tauri IPC active" : "";
    out.push(
      `## 3. Dependency & Impact Graph (${graph.stats.indexed_files} source files indexed in ${graph.stats.elapsed_ms}ms${tauriNote})`,
    );
    out.push("```mermaid");
    out.push(graph.mermaid);
    out.push("```");
    out.push("");

    if (graph.ipc_bridges.length > 0) {
      out.push("### Cross-Language Tauri IPC & Event Bridges");
      for (const b of graph.ipc_bridges) {
        const kind = b.type === "tauri_command" ? "invoke" : "event";
        const reg = b.type === "tauri_command" ? (b.registered ? "registered" : "UNREGISTERED!") : "";
        out.push(
          `- \`${kind}:${b.name}\`${reg ? ` (${reg})` : ""}: \`${b.from_file}:${b.from_line}\` → \`${b.to_file}:${b.to_line}\``,
        );
      }
      out.push("");
    }

    if (graph.parallel_consumers.length) {
      out.push("### Untouched Parallel Consumers");
      out.push("Check for the same behavior in these unchanged files. Shared imports alone do not imply a bug.");
      const paths = (list) => list.map((p) => `\`${p}\``).join(", ");
      for (const c of graph.parallel_consumers) {
        out.push(`- \`${c.file}\` shares ${paths(c.shared_deps)} with ${paths(c.related_changed_files)}`);
      }
      out.push("");
    }

    out.push("### Recommended Review Order (Contracts & Leaf Dependencies First)");
    out.push("| # | Risk | Blast | File | Lang | Why |");
    out.push("|---|------|-------|------|------|-----|");
    for (const r of graph.review_order) {
      out.push(`| ${r.order} | ${r.risk_tier} | ${r.blast_score} | \`${r.path}\` | ${r.lang} | ${r.reason} |`);
    }
    out.push("");

    out.push("### Changed Symbols & Caller Impact (1-2 Hop)");
    for (const f of graph.files) {
      out.push(
        `#### \`${f.path}\` (${f.status}, +${f.insertions}/-${f.deletions}, blast=${f.blast_score}, callers=${f.upstream_1hop_total} direct / ${f.upstream_2hop_count} 2-hop)`,
      );
      if (f.upstream_1hop.length > 0) {
        const suffix =
          f.upstream_1hop_total > f.upstream_1hop.length
            ? ` (+${f.upstream_1hop_total - f.upstream_1hop.length} more)`
            : "";
        out.push(`- **Imported/Called by**: ${f.upstream_1hop.map((x) => `\`${x}\``).join(", ")}${suffix}`);
      }
      if (f.downstream_1hop.length > 0) {
        const suffix =
          f.downstream_1hop_total > f.downstream_1hop.length
            ? ` (+${f.downstream_1hop_total - f.downstream_1hop.length} more)`
            : "";
        out.push(`- **Depends on**: ${f.downstream_1hop.map((x) => `\`${x}\``).join(", ")}${suffix}`);
      }
      if (f.changed_symbols.length > 0) {
        out.push("- **Changed symbols**:");
        for (const s of f.changed_symbols) {
          const sigTag = s.signature_changed ? " **[SIGNATURE CHANGED]**" : "";
          const callerSummary =
            s.callers.length > 0
              ? ` → callers (${s.total_caller_sites}): ` +
                s.callers.map((c) => `\`${c.file}:${c.line}\`(${c.via})`).join(", ")
              : "";
          out.push(`  - \`${s.kind} ${s.name}\` (L${s.lines})${sigTag}${callerSummary}`);
        }
      }
      out.push("");
    }
  }

  if (target) {
    out.push("## 4. Review Checklist & Diff Commands");
    if (target.reviewable_files.length === 0) {
      out.push("- No reviewable files found.");
    } else {
      for (const f of target.reviewable_files) {
        out.push(`- [ ] \`${f.path}\` (${f.status}, +${f.insertions}/-${f.deletions}) — \`${f.diff_cmd}\``);
      }
    }
    if (target.excluded_files.length > 0) {
      out.push("");
      out.push("<details><summary>Excluded files</summary>");
      out.push("");
      for (const e of target.excluded_files) {
        out.push(`- \`${e.path}\` (${e.reason})`);
      }
      out.push("</details>");
    }
    out.push("");
  }

  if (rulesResult || policy?.text) {
    out.push(policy?.text ? "## 5. Governance Policy & Matched Review Rules" : "## 5. Matched Review Rules");
    if (policy?.text) {
      out.push("### Project Policy & Scope Boundaries");
      out.push(policy.text);
      out.push("");
    }
    if (rulesResult?.global_principles?.length > 0) {
      out.push("### Global Principles");
      for (const p of rulesResult.global_principles) out.push(`- ${p}`);
      out.push("");
    }
    for (const g of rulesResult?.groups || []) {
      out.push(`### Rule Group: ${g.rule_names.length > 0 ? g.rule_names.join(" + ") : "General"}`);
      out.push(`- **Files**: ${g.files.map((x) => `\`${x}\``).join(", ")}`);
      for (const item of g.checklist) out.push(`- ${item}`);
      out.push("");
    }
  }

  return out.join("\n");
}

function main() {
  const { command, opts } = parseArgs(process.argv);
  const background = loadBackground(opts);
  const rulesLoaded = loadMergedRules(opts.repo, opts.rule);
  const policyLoaded = loadPolicy(opts.repo, opts.policy);
  const excludePatterns = [...(rulesLoaded.data.default_excludes || []), ...opts.exclude];

  let payload;
  let mdPayload;

  if (command === "rules") {
    let files = opts.positionals;
    if (files.length === 0) {
      const target = collectReviewTarget(opts.repo, opts, excludePatterns);
      files = target.reviewable_files.map((f) => f.path);
    }
    const rulesResult = resolveRulesForFiles(files, rulesLoaded.data);
    payload = { schema_version: SCHEMA_VERSION, rules_sources: rulesLoaded.sources, ...rulesResult };
    mdPayload = formatMarkdown({ rulesResult });
  } else if (command === "preview") {
    const target = collectReviewTarget(opts.repo, opts, excludePatterns);
    payload = {
      schema_version: SCHEMA_VERSION,
      ...sanitizeTarget(target),
      ...(background ? { background } : {}),
    };
    mdPayload = formatMarkdown({ target, background });
  } else if (command === "graph") {
    const target = collectReviewTarget(opts.repo, opts, excludePatterns);
    const graph = buildDependencyGraph(target, rulesLoaded.data);
    payload = {
      schema_version: SCHEMA_VERSION,
      mode: target.mode,
      head_git_ref: target.head_git_ref,
      warnings: target.warnings,
      diff_composition: target.diff_composition,
      ...(target.pr ? { pr: target.pr } : {}),
      graph,
    };
    mdPayload = formatMarkdown({ target, graph, background });
  } else if (command === "pack") {
    const target = collectReviewTarget(opts.repo, opts, excludePatterns);
    const graph = buildDependencyGraph(target, rulesLoaded.data);
    const rulesResult = resolveRulesForFiles(
      target.reviewable_files.map((f) => f.path),
      rulesLoaded.data,
    );
    payload = {
      schema_version: SCHEMA_VERSION,
      ...sanitizeTarget(target),
      ...(background ? { background } : {}),
      rules_sources: rulesLoaded.sources,
      ...(policyLoaded.source ? { policy_source: policyLoaded.source, policy: policyLoaded.text } : {}),
      graph,
      rules: rulesResult,
    };
    mdPayload = formatMarkdown({ target, graph, rulesResult, policy: policyLoaded, background });
  } else {
    throw new Error(`Unknown command "${command}". Expected one of: pack, preview, graph, rules.`);
  }

  const rendered = opts.format === "json" ? JSON.stringify(payload, null, 2) + "\n" : mdPayload + "\n";

  if (opts.output) {
    fs.mkdirSync(path.dirname(opts.output), { recursive: true });
    fs.writeFileSync(opts.output, rendered, "utf8");
    console.log(`Wrote revgraph output to ${opts.output}`);
  } else {
    process.stdout.write(rendered);
  }
}

const isMain =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  process.stdout.on("error", (err) => {
    if (err.code === "EPIPE") process.exit(0);
    throw err;
  });
  try {
    main();
  } catch (err) {
    console.error(`[revgraph] Error: ${err.message}`);
    process.exit(1);
  }
}
