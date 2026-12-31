import path from "node:path";
import { getFileDiffInfo, isTestFile, listRepoFiles, matchesAnyGlob, readGraphFiles } from "./git.mjs";
import { escapeRegExp, GENERIC_SYMBOLS } from "./parsers/common.mjs";
import { buildTsAliasIndex, parseTsFile } from "./parsers/ts.mjs";
import { parsePythonFile } from "./parsers/python.mjs";
import { buildGoModuleIndex, parseGoFile } from "./parsers/go.mjs";
import { buildRustModuleIndex, parseRustFile } from "./parsers/rust.mjs";
import { analyzeTauriBridges, detectTauriRepo } from "./parsers/tauri.mjs";

const PARSED_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs)$/;

function detectLang(relPath) {
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(relPath)) return "ts";
  if (relPath.endsWith(".py")) return "python";
  if (relPath.endsWith(".go")) return "go";
  if (relPath.endsWith(".rs")) return "rust";
  return null;
}

function isBarrelFile(relPath) {
  return (
    relPath.endsWith("/mod.rs") ||
    relPath.endsWith("/lib.rs") ||
    relPath === "lib.rs" ||
    relPath.endsWith("/index.ts") ||
    relPath.endsWith("/index.tsx") ||
    relPath.endsWith("/index.js") ||
    relPath.endsWith("/__init__.py") ||
    relPath === "__init__.py"
  );
}

function isDocOrConfigFile(relPath) {
  return (
    /\.(?:md|mdx|txt|rst|json|yaml|yml|toml|ini|env|lock)$/i.test(relPath) ||
    /(?:^|\/)(?:\.[^/]+|LICENSE|NOTICE|AUTHORS|CODEOWNERS|README)$/i.test(relPath)
  );
}

function isContractFile(relPath) {
  return (
    /\.(?:sql|proto|graphql|gql|avsc)$/i.test(relPath) ||
    /(?:^|\/)(?:schema|migrations?|types|contracts?|openapi)\b/i.test(relPath) ||
    /\.d\.ts$/.test(relPath)
  );
}

function rangesOverlap(aStart, aEnd, ranges) {
  for (const r of ranges) {
    if (r.start <= aEnd && r.end >= aStart) return true;
  }
  return false;
}

/**
 * Compute bottom-up topological levels within the changed-files subgraph.
 * Leaf dependencies (files depended on by other changed files) get level 0 so they are reviewed first.
 */
function computeChangedTopoLevels(changedPaths, outgoing) {
  const changedSet = new Set(changedPaths);
  const inDegree = new Map();
  const revAdj = new Map(); // dep -> [dependents]

  for (const p of changedPaths) {
    inDegree.set(p, 0);
    revAdj.set(p, []);
  }
  for (const p of changedPaths) {
    for (const dep of outgoing.get(p) || []) {
      if (changedSet.has(dep) && dep !== p) {
        inDegree.set(p, inDegree.get(p) + 1);
        revAdj.get(dep).push(p);
      }
    }
  }

  const levels = new Map();
  const queue = [];
  for (const [p, deg] of inDegree.entries()) {
    if (deg === 0) {
      levels.set(p, 0);
      queue.push(p);
    }
  }

  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    const curLvl = levels.get(cur);
    for (const dependent of revAdj.get(cur) || []) {
      const nextLvl = Math.max(levels.get(dependent) ?? 0, curLvl + 1);
      levels.set(dependent, nextLvl);
      const rem = inDegree.get(dependent) - 1;
      inDegree.set(dependent, rem);
      if (rem === 0) queue.push(dependent);
    }
  }

  // Any nodes remaining in a cycle get a deterministic middle level
  for (const p of changedPaths) {
    if (!levels.has(p)) levels.set(p, 1);
  }
  return levels;
}

// A sibling is an unchanged entry point that uses the same dependency as a changed one.
// Skip common utilities and barrels that would connect unrelated features.
function findParallelConsumers(target, parsed, incoming, diffs) {
  const limit = 8;
  const touched = new Set([...target.reviewable_files, ...target.excluded_files].map((f) => f.path));
  const candidates = new Map();
  for (const [path, diff] of diffs) {
    if (isTestFile(path) || isBarrelFile(path)) continue;
    const edits = new Set([...diff.added_text, ...diff.removed_text].join("\n").match(/[\w$]+/g));
    for (const { target: dep, symbols, kind } of parsed.get(path)?.imports || []) {
      const users = incoming.get(dep);
      if (kind === "mod" || !users || users.size < 2) continue;
      const names = symbols.filter((name) => edits.has(name));
      if (symbols.length && !names.length) continue;
      if (!names.length && (isBarrelFile(dep) || users.size > limit)) continue;
      const matches = [];
      for (const file of users) {
        if (touched.has(file) || isTestFile(file)) continue;
        const other = parsed.get(file)?.imports.find((imp) => imp.target === dep);
        if (!other || other.kind === "mod") continue;
        if (names.length && !names.some((name) => other.symbols.includes(name))) continue;
        matches.push(file);
        if (matches.length > limit) break;
      }
      if (matches.length > limit) continue;
      for (const file of matches) {
        if (!candidates.has(file)) candidates.set(file, { file, deps: new Set(), changed: new Set() });
        const entry = candidates.get(file);
        entry.deps.add(dep);
        entry.changed.add(path);
      }
    }
  }
  return [...candidates.values()]
    .sort((a, b) => b.deps.size - a.deps.size || a.file.localeCompare(b.file))
    .slice(0, limit)
    .map(({ file, deps, changed }) => ({
      file, shared_deps: [...deps].sort(), related_changed_files: [...changed].sort(),
    }));
}

/**
 * Build full repository dependency & changed-symbol impact graph.
 */
export function buildDependencyGraph(target, rulesData = {}) {
  const t0 = Date.now();
  const changedSet = new Set(target.reviewable_files.map((f) => f.path));
  const deletedSet = new Set(
    target.reviewable_files.filter((f) => f.status === "deleted").map((f) => f.path),
  );

  const repoFiles = listRepoFiles(target);
  const allRepoFileSet = new Set(repoFiles);
  for (const f of target.reviewable_files) {
    if (f.status === "deleted") allRepoFileSet.delete(f.path);
    else allRepoFileSet.add(f.path);
  }
  const allRepoFiles = Array.from(allRepoFileSet).sort();

  // Include deleted source files in resolution set so surviving imports to deleted files resolve -> BROKEN_IMPORT
  const resolveFileSet = new Set(allRepoFiles);
  for (const d of deletedSet) resolveFileSet.add(d);

  const codeFiles = allRepoFiles.filter((f) => PARSED_EXT_RE.test(f));
  const enableTauri = detectTauriRepo(allRepoFiles);

  const configs = allRepoFiles.filter((f) => /(^|\/)(?:[tj]sconfig\.json|go\.mod)$/.test(f));
  const fileContents = readGraphFiles(target, [...codeFiles, ...configs]);
  const tsAliasIndex = buildTsAliasIndex(fileContents);
  const goIndex = buildGoModuleIndex(fileContents, Array.from(resolveFileSet));
  const rustFilesForIndex = Array.from(resolveFileSet).filter((f) => f.endsWith(".rs"));
  const rustIndex = buildRustModuleIndex(rustFilesForIndex);

  const parsed = new Map();

  for (const rel of codeFiles) {
    const content = fileContents.get(rel) || "";

    const lang = detectLang(rel);
    if (lang === "ts") {
      parsed.set(rel, parseTsFile(rel, content, resolveFileSet, tsAliasIndex, { enableTauri }));
    } else if (lang === "python") {
      parsed.set(rel, parsePythonFile(rel, content, resolveFileSet));
    } else if (lang === "go") {
      parsed.set(rel, parseGoFile(rel, content, goIndex));
    } else if (lang === "rust") {
      parsed.set(rel, parseRustFile(rel, content, resolveFileSet, rustIndex, { enableTauri }));
    }
  }

  // Adjacency lists
  const outgoing = new Map();
  const incoming = new Map();
  const addEdge = (from, to) => {
    if (from === to) return;
    if (!outgoing.has(from)) outgoing.set(from, new Set());
    if (!incoming.has(to)) incoming.set(to, new Set());
    outgoing.get(from).add(to);
    incoming.get(to).add(from);
  };

  for (const [rel, info] of parsed.entries()) {
    for (const imp of info.imports) {
      addEdge(rel, imp.target);
    }
  }

  // Precompute diffs for reviewable files
  const diffInfoByFile = new Map();
  for (const fileEntry of target.reviewable_files) {
    diffInfoByFile.set(fileEntry.path, getFileDiffInfo(target, fileEntry));
  }

  // Optional auto-detected Tauri IPC bridges & checks
  const tauriResult = enableTauri
    ? analyzeTauriBridges({ parsed, changedSet, diffInfoByFile, rangesOverlap, addEdge })
    : { ipcBridges: [], staticAlerts: [], tsInvokeMap: new Map() };

  const staticAlerts = [...tauriResult.staticAlerts];
  const ipcBridges = tauriResult.ipcBridges;

  // Universal static check: BROKEN_IMPORT (surviving file imports a deleted file)
  for (const delPath of deletedSet) {
    const importers = Array.from(incoming.get(delPath) || []).filter((f) => !deletedSet.has(f)).sort();
    if (importers.length > 0) {
      const sample = importers.slice(0, 5).map((f) => `\`${f}\``).join(", ");
      const more = importers.length > 5 ? ` (+${importers.length - 5} more)` : "";
      staticAlerts.push({
        severity: "critical",
        code: "BROKEN_IMPORT",
        file: delPath,
        message: `Deleted file is still imported by ${importers.length} file(s): ${sample}${more}.`,
      });
    }
  }

  // Declarative static alerts from rules.json
  const declarativeAlerts = rulesData.static_alerts || [];
  const compiledDeclarative = declarativeAlerts.map((rule) => {
    let diffRe = null;
    let importRe = null;
    try {
      if (rule.diff_regex) diffRe = new RegExp(rule.diff_regex);
      if (rule.import_regex) importRe = new RegExp(rule.import_regex);
    } catch (err) {
      throw new Error(`Invalid regex in static_alerts "${rule.id || "unnamed"}": ${err.message}`);
    }
    return { ...rule, _diffRe: diffRe, _importRe: importRe };
  });

  // Per-changed-file analysis
  const fileAnalysis = [];
  const seenFiles = new Set();
  let totalInsertions = 0;
  let totalDeletions = 0;

  for (const fileEntry of target.reviewable_files) {
    const rel = fileEntry.path;
    if (seenFiles.has(rel)) continue;
    seenFiles.add(rel);
    totalInsertions += fileEntry.insertions || 0;
    totalDeletions += fileEntry.deletions || 0;

    const diffInfo = diffInfoByFile.get(rel);
    const info = parsed.get(rel);

    // Run declarative static alerts
    for (const rule of compiledDeclarative) {
      if (rule.patterns && rule.patterns.length > 0 && !matchesAnyGlob(rel, rule.patterns)) {
        continue;
      }
      if (rule._diffRe) {
        const touched = [...diffInfo.added_text, ...diffInfo.removed_text].some((l) =>
          rule._diffRe.test(l),
        );
        if (touched) {
          staticAlerts.push({
            severity: rule.severity || "high",
            code: rule.id || "RULE_ALERT",
            file: rel,
            message: rule.message,
          });
        }
      }
      if (rule._importRe && info) {
        const matchedImports = info.imports
          .map((i) => i.target)
          .filter((t) => rule._importRe.test(t));
        if (matchedImports.length > 0) {
          staticAlerts.push({
            severity: rule.severity || "medium",
            code: rule.id || "IMPORT_BOUNDARY_ALERT",
            file: rel,
            message: `${rule.message} (matched: ${matchedImports.slice(0, 3).join(", ")})`,
          });
        }
      }
    }

    const up1 = Array.from(incoming.get(rel) || []).sort();
    const down1 = Array.from(outgoing.get(rel) || []).sort();

    // 2-hop upstream callers with barrel-file fan-out guard
    const up1Set = new Set(up1);
    const up2Set = new Set();
    const modStem = path.posix.basename(rel, path.posix.extname(rel));
    for (const caller of up1) {
      const callerIsBarrel = isBarrelFile(caller);
      for (const caller2 of incoming.get(caller) || []) {
        if (caller2 === rel || up1Set.has(caller2)) continue;
        if (callerIsBarrel) {
          const txt = fileContents.get(caller2) || "";
          if (modStem && !["mod", "index", "__init__", "lib"].includes(modStem) && txt.includes(modStem)) {
            up2Set.add(caller2);
          }
        } else {
          up2Set.add(caller2);
        }
      }
    }
    const up2 = Array.from(up2Set).sort();

    // Changed symbols intersecting diff hunks
    const changedSymbols = [];
    if (info && diffInfo.added_lines.length > 0) {
      const rustCmdNames = new Set((info.tauriCommands || []).map((c) => c.name));
      for (const sym of info.symbols) {
        if (rangesOverlap(sym.startLine, sym.endLine, diffInfo.added_lines)) {
          const sigChanged = rangesOverlap(sym.startLine, sym.sigEndLine, diffInfo.added_lines);
          const lookupName = sym.shortName || sym.name;
          const isTauriCmd = rustCmdNames.has(lookupName);
          const shouldSearchCallers = sym.exported || isTauriCmd || info.lang === "go";
          const callers = shouldSearchCallers
            ? findSymbolCallers({
                defFile: rel,
                symbolName: lookupName,
                lang: info.lang,
                up1,
                up2,
                tsInvokeMap: tauriResult.tsInvokeMap,
                fileContents,
                parsed,
                changedSet,
                goIndex,
              })
            : { sites: [], total: 0 };
          changedSymbols.push({
            name: sym.name,
            kind: isTauriCmd ? "tauri_command" : sym.kind,
            exported: sym.exported,
            lines: `${sym.startLine}-${sym.endLine}`,
            signature_changed: sigChanged,
            callers: callers.sites.slice(0, 8),
            total_caller_sites: callers.total,
          });
        }
      }
    }

    const fileIpcEdges = ipcBridges.filter((b) => b.from_file === rel || b.to_file === rel);
    const hasSigChange = changedSymbols.some((s) => s.signature_changed && s.exported);
    const blastScore =
      up1.length * 3 +
      Math.min(up2.length, 30) +
      fileIpcEdges.length * 5 +
      (hasSigChange ? 5 : 0) +
      (isContractFile(rel) ? 10 : 0);

    const riskTier = blastScore >= 25 ? "high" : blastScore >= 10 ? "medium" : "low";

    fileAnalysis.push({
      path: rel,
      status: fileEntry.status,
      lang: detectLang(rel) || "other",
      insertions: fileEntry.insertions,
      deletions: fileEntry.deletions,
      blast_score: blastScore,
      risk_tier: riskTier,
      upstream_1hop: up1.slice(0, 15),
      upstream_1hop_total: up1.length,
      upstream_2hop_count: up2.length,
      downstream_1hop: down1.slice(0, 15),
      downstream_1hop_total: down1.length,
      changed_symbols: changedSymbols.slice(0, 12),
      ipc_bridges: fileIpcEdges,
    });
  }

  // Universal PR/scope triage alerts
  const pr = target.pr;
  if (pr?.ci_checks?.failed.length) {
    staticAlerts.push({
      severity: "high", code: "CI_CHECK_FAILED", file: `PR #${pr.number}`,
      message: `Failed checks: ${pr.ci_checks.failed.join(", ")}. Inspect logs and compare with the base.`,
    });
  }
  if (pr?.mergeable === "CONFLICTING" || pr?.merge_state_status === "DIRTY") {
    staticAlerts.push({
      severity: "high", code: "MERGE_CONFLICT", file: `PR #${pr.number}`,
      message: `GitHub reports conflicts with ${pr.base_ref}.`,
    });
  }
  for (const issue of pr?.linked_issue_details || []) {
    if (pr.state !== "OPEN" || issue.state !== "CLOSED" || !pr.linked_issues.closing.includes(issue.number)) continue;
    staticAlerts.push({
      severity: "medium", code: "LINKED_ISSUE_CLOSED", file: `#${issue.number}`,
      message: "This PR targets an already closed issue. Check the resolution and reproduce on the current base.",
    });
  }
  if (fileAnalysis.length >= 20 || totalInsertions >= 1000) {
    staticAlerts.push({
      severity: "medium",
      code: "LARGE_PR",
      file: fileAnalysis[0]?.path || ".",
      message: `Large change (${fileAnalysis.length} reviewable files, +${totalInsertions}/-${totalDeletions} lines). Verify scope and architectural alignment before line-by-line review.`,
    });
  }

  if (target.pr?.overlapping_prs?.length > 0) {
    const summary = target.pr.overlapping_prs
      .map((p) => `#${p.number}${p.is_draft ? " [Draft]" : ""} "${p.title}" (${p.reason})`)
      .join(" | ");
    staticAlerts.push({
      severity: "high",
      code: "POTENTIAL_OVERLAPPING_PR",
      file: `PR #${target.pr.number}`,
      message: `Potential overlapping open PR(s) detected: ${summary}. Inspect them first to avoid reviewing duplicate implementations.`,
    });
  }

  // Automatic bottom-up Recommended Review Order (contracts -> topological leaf code -> consumers -> tests -> docs)
  const topoLevels = computeChangedTopoLevels(
    fileAnalysis.map((f) => f.path),
    outgoing,
  );
  const orderBucket = (f) => {
    if (isTestFile(f.path)) return 80;
    if (isDocOrConfigFile(f.path)) return 90;
    if (isContractFile(f.path)) return 0;
    return 10 + (topoLevels.get(f.path) || 0);
  };

  const reviewOrder = [...fileAnalysis]
    .sort((a, b) => orderBucket(a) - orderBucket(b) || b.blast_score - a.blast_score || a.path.localeCompare(b.path))
    .map((f, idx) => ({
      order: idx + 1,
      path: f.path,
      lang: f.lang,
      risk_tier: f.risk_tier,
      blast_score: f.blast_score,
      reason: buildOrderReason(f, topoLevels.get(f.path) || 0),
    }));

  const parallelConsumers = findParallelConsumers(target, parsed, incoming, diffInfoByFile);
  const mermaid = buildMermaidGraph(fileAnalysis, ipcBridges, changedSet);

  return {
    stats: {
      indexed_files: codeFiles.length,
      changed_files: fileAnalysis.length,
      ipc_bridges: ipcBridges.length,
      static_alerts: staticAlerts.length,
      tauri_detected: enableTauri,
      elapsed_ms: Date.now() - t0,
    },
    static_alerts: staticAlerts,
    review_order: reviewOrder,
    parallel_consumers: parallelConsumers,
    ipc_bridges: ipcBridges,
    files: fileAnalysis,
    mermaid,
  };
}

function findSymbolCallers({
  defFile,
  symbolName,
  lang,
  up1,
  up2,
  tsInvokeMap,
  fileContents,
  parsed,
  changedSet,
  goIndex,
}) {
  const sites = [];
  let total = 0;

  if (lang === "rust" && tsInvokeMap.has(symbolName)) {
    for (const inv of tsInvokeMap.get(symbolName)) {
      total++;
      sites.push({ file: inv.file, line: inv.line, via: "tauri:invoke" });
    }
  }

  if (!symbolName || symbolName.length < 3 || GENERIC_SYMBOLS.has(symbolName)) {
    return { sites, total };
  }

  const candidates = new Set([...up1, ...up2.slice(0, 40)]);
  for (const ch of changedSet) {
    if (ch !== defFile && parsed.get(ch)?.lang === lang) candidates.add(ch);
  }
  // In Go, sibling files in the same package share symbols without importing each other
  if (lang === "go") {
    const dir = path.posix.dirname(defFile);
    const key = dir === "." ? "" : dir;
    for (const sib of goIndex.pkgFiles.get(key) || []) {
      if (sib !== defFile) candidates.add(sib);
    }
  }

  const symRe = new RegExp(`\\b${escapeRegExp(symbolName)}\\b`);
  for (const cand of candidates) {
    if (cand === defFile) continue;
    const text = fileContents.get(cand);
    if (!text || !text.includes(symbolName)) continue;
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (symRe.test(lines[i])) {
        if (/^\s*(?:import|from|export|use|pub\s+use)\b/.test(lines[i])) continue;
        total++;
        if (sites.length < 10) {
          sites.push({
            file: cand,
            line: i + 1,
            via: up1.includes(cand) ? "direct" : "transitive",
            snippet: lines[i].trim().slice(0, 90),
          });
        }
      }
    }
  }

  return { sites, total };
}

function buildOrderReason(f, topoLevel) {
  const parts = [];
  if (f.ipc_bridges.length > 0) parts.push(`${f.ipc_bridges.length} IPC bridge(s)`);
  if (isContractFile(f.path)) parts.push("contract/schema");
  if (f.upstream_1hop_total > 0) parts.push(`${f.upstream_1hop_total} direct dependent(s)`);
  if (f.changed_symbols.some((s) => s.signature_changed)) parts.push("signature changed");
  if (parts.length === 0) {
    if (isTestFile(f.path)) parts.push("test");
    else if (isDocOrConfigFile(f.path)) parts.push("docs/config");
    else parts.push(topoLevel === 0 ? "leaf module" : `consumer (depth ${topoLevel})`);
  }
  return parts.join(", ");
}

function buildMermaidGraph(fileAnalysis, ipcBridges, changedSet) {
  const MAX_NODES = 32;
  const nodeIds = new Map();
  let nextId = 1;

  const getId = (rel) => {
    if (!nodeIds.has(rel)) {
      if (nodeIds.size >= MAX_NODES) return null;
      nodeIds.set(rel, `N${nextId++}`);
    }
    return nodeIds.get(rel);
  };

  const escapeLabel = (s) => s.replace(/"/g, "'");

  const lines = ["graph LR"];
  const edges = new Set();

  const graphCandidates = [...fileAnalysis]
    .filter(
      (f) =>
        PARSED_EXT_RE.test(f.path) ||
        f.upstream_1hop_total > 0 ||
        f.downstream_1hop_total > 0 ||
        f.ipc_bridges.length > 0,
    )
    .sort((a, b) => b.blast_score - a.blast_score);

  for (const f of graphCandidates) {
    const id = getId(f.path);
    if (!id) break;
    const tag = f.risk_tier === "high" ? "🔥 " : "";
    lines.push(`  ${id}["${tag}${escapeLabel(f.path)}"]:::changed`);
  }

  for (const b of ipcBridges) {
    const fromId = getId(b.from_file);
    const toId = getId(b.to_file);
    if (!fromId || !toId) continue;
    if (!changedSet.has(b.from_file)) {
      lines.push(`  ${fromId}["${escapeLabel(b.from_file)}"]:::caller`);
    }
    if (!changedSet.has(b.to_file)) {
      lines.push(`  ${toId}["${escapeLabel(b.to_file)}"]:::dep`);
    }
    const label = b.type === "tauri_command" ? `invoke:${b.name}` : `event:${b.name}`;
    const edgeStr = `  ${fromId} ==>|"${label}"| ${toId}`;
    if (!edges.has(edgeStr)) {
      edges.add(edgeStr);
      lines.push(edgeStr);
    }
  }

  for (const f of fileAnalysis) {
    const fId = nodeIds.get(f.path);
    if (!fId) continue;

    for (const dep of f.downstream_1hop) {
      if (!changedSet.has(dep)) continue;
      const dId = nodeIds.get(dep);
      if (dId) {
        const edgeStr = `  ${fId} --> ${dId}`;
        if (!edges.has(edgeStr)) {
          edges.add(edgeStr);
          lines.push(edgeStr);
        }
      }
    }

    // Top 3 unchanged upstream callers per changed file
    let shownCallers = 0;
    const changedCallerCount = f.upstream_1hop.filter((c) => changedSet.has(c)).length;
    for (const caller of f.upstream_1hop) {
      if (changedSet.has(caller)) continue;
      if (shownCallers >= 3) break;
      const cId = getId(caller);
      if (!cId) break;
      lines.push(`  ${cId}["${escapeLabel(caller)}"]:::caller`);
      const edgeStr = `  ${cId} --> ${fId}`;
      if (!edges.has(edgeStr)) {
        edges.add(edgeStr);
        lines.push(edgeStr);
        shownCallers++;
      }
    }
    const externalTotal = Math.max(0, f.upstream_1hop_total - changedCallerCount);
    if (externalTotal > shownCallers) {
      const rest = externalTotal - shownCallers;
      const extraId = `MORE_${fId}`;
      lines.push(`  ${extraId}["+${rest} more callers"]:::muted`);
      lines.push(`  ${extraId} -.-> ${fId}`);
    }
  }

  lines.push("  classDef changed fill:#fff3cd,stroke:#d97706,stroke-width:2px,color:#111");
  lines.push("  classDef caller fill:#e0f2fe,stroke:#0284c7,color:#111");
  lines.push("  classDef dep fill:#f3e8ff,stroke:#7c3aed,color:#111");
  lines.push("  classDef muted fill:#f3f4f6,stroke:#9ca3af,stroke-dasharray:3 3,color:#555");

  const seenDecl = new Set();
  const deduped = [];
  for (const l of lines) {
    if (/^\s+N\d+\[/.test(l)) {
      if (seenDecl.has(l)) continue;
      seenDecl.add(l);
    }
    deduped.push(l);
  }
  return deduped.join("\n");
}
