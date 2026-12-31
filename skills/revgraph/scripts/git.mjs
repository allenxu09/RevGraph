import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Run a command safely without shell interpolation.
 */
export function runCmd(bin, args, cwd, { allowFailure = false, maxBuffer = 64 * 1024 * 1024 } = {}) {
  try {
    const out = execFileSync(bin, args, {
      cwd,
      encoding: "utf8",
      maxBuffer,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout: out, stderr: "", code: 0 };
  } catch (err) {
    if (allowFailure) {
      return {
        ok: false,
        stdout: err.stdout ? String(err.stdout) : "",
        stderr: err.stderr ? String(err.stderr) : err.message,
        code: typeof err.status === "number" ? err.status : 1,
      };
    }
    const detail = err.stderr ? String(err.stderr).trim() : err.message;
    throw new Error(`Command failed: ${bin} ${args.join(" ")}\n${detail}`);
  }
}

export function git(repoDir, args, opts = {}) {
  return runCmd("git", ["--no-pager", ...args], repoDir, opts);
}

/**
 * Convert a glob pattern (*, **, ?) into a RegExp matching posix paths.
 */
export function globToRegex(pattern) {
  const normalized = pattern.trim().replace(/\\/g, "/");
  let re = "^";
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else if ("+.^$|()[]{}\\".includes(ch)) {
      re += "\\" + ch;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += "$";
  return new RegExp(re);
}

export function matchesAnyGlob(relPath, patterns) {
  const p = relPath.replace(/\\/g, "/");
  const base = path.posix.basename(p);
  for (const pat of patterns) {
    if (!pat) continue;
    const regex = globToRegex(pat);
    if (regex.test(p)) return pat;
    if (!pat.includes("/") && regex.test(base)) return pat;
  }
  return null;
}

export function parsePrInput(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  const numOnly = trimmed.match(/^#?(\d+)$/);
  if (numOnly) return { number: Number(numOnly[1]), raw: trimmed };
  const urlMatch = trimmed.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/i);
  if (urlMatch) {
    return { repo: urlMatch[1], number: Number(urlMatch[2]), raw: trimmed };
  }
  throw new Error(`Invalid --pr value "${raw}". Expected PR number (e.g. 123) or GitHub PR URL.`);
}

export function extractLinkedIssues(prJson) {
  const selfNum = Number(prJson.number);
  const closingSet = new Set();
  const referencedSet = new Set();
  const repo = prJson.url?.split("/pull/")[0]?.toLowerCase();

  if (Array.isArray(prJson.closingIssuesReferences)) {
    for (const ref of prJson.closingIssuesReferences) {
      if (repo && ref?.url && !ref.url.toLowerCase().startsWith(repo + "/")) continue;
      const n = Number(ref?.number);
      if (Number.isInteger(n) && n > 0 && n !== selfNum) closingSet.add(n);
    }
  }

  // Strip HTML comments (e.g. PR template examples) before scanning
  const cleanBody = String(prJson.body || "").replace(/<!--[\s\S]*?-->/g, "");
  // Bare numbers are local. Never look up another repository's #42 as this repository's #42.
  const fullText = `${prJson.title || ""}\n${cleanBody}`.replace(
    /https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/(?:issues|pull)\/\d+/gi,
    (url) => !repo || url.toLowerCase().startsWith(repo + "/") ? url : "",
  );
  const closingRe =
    /\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?)\s*:?\s*(?:https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/|#)(\d+)\b/gi;
  for (const m of fullText.matchAll(closingRe)) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0 && n !== selfNum) closingSet.add(n);
  }

  const anyRefRe = /(?:^|[\s([,:;/（，、])(?:#|https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/(?:issues|pull)\/)(\d+)\b/g;
  for (const m of fullText.matchAll(anyRefRe)) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0 && n !== selfNum && !closingSet.has(n)) {
      referencedSet.add(n);
    }
  }

  return {
    closing: Array.from(closingSet).sort((a, b) => a - b),
    referenced: Array.from(referencedSet).sort((a, b) => a - b),
  };
}

function linkedIssueDetails(root, pr, warnings) {
  const { closing, referenced } = pr.linked_issues;
  const numbers = [...closing, ...referenced].slice(0, 8);
  if (!numbers.length) return [];
  const [, owner, name] = new URL(pr.url).pathname.split("/");
  const fields = numbers.map((n) =>
    `i${n}: issueOrPullRequest(number: ${n}) { ... on Issue { number state stateReason } }`,
  );
  const query = `query($owner:String!, $name:String!) { repository(owner:$owner, name:$name) { ${fields.join(" ")} } }`;
  const result = runCmd(
    "gh", ["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `query=${query}`],
    root, { allowFailure: true },
  );
  if (result.ok) {
    const data = JSON.parse(result.stdout).data?.repository;
    return Object.values(data || {}).filter((issue) => issue?.number)
      .map(({ number, state, stateReason }) => ({ number, state, state_reason: stateReason }));
  }
  warnings.push("Linked issue states unavailable. Verify the references manually.");
  return [];
}

export function summarizeCiChecks(rollup) {
  if (!Array.isArray(rollup)) return null;
  const checks = { total: rollup.length, passed: 0, failed: [], pending: [], skipped: 0 };
  for (const item of rollup) {
    const name = item.name || item.context || "unnamed";
    const state = item.conclusion || item.state;
    if (["FAILURE", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(state)) {
      checks.failed.push(name);
    } else if (state === "SUCCESS") checks.passed++;
    else if (["SKIPPED", "NEUTRAL", "CANCELLED", "STALE"].includes(state)) checks.skipped++;
    else checks.pending.push(name);
  }
  return checks;
}

export function isTestFile(relPath) {
  return (
    /(?:^|\/)(?:tests?|__tests__|fixtures)\//.test(relPath) ||
    /\.(?:test|spec)\.[a-z]+$/i.test(relPath) ||
    /(?:^|\/)test_[^/]+\.py$/.test(relPath) ||
    /(?:^|[/_])tests?\.(?:go|rs|py)$/.test(relPath)
  );
}

function diffComposition(files) {
  const groups = {};
  for (const file of files) {
    const p = file.path;
    let group = "other";
    if (isTestFile(p)) group = "tests";
    else if (/(?:^|\/)docs?\/|\.(mdx?|rst|txt)$/i.test(p)) group = "docs";
    else if (/^(?:\.github\/workflows\/|\.circleci\/|\.gitlab-ci\.yml|Jenkinsfile)/.test(p)) group = "ci";
    else if (/\.(?:[cm]?[jt]sx?|py|go|rs|sql|sh)$/i.test(p)) group = "code";
    const bucket = groups[group] ??= { files: 0, insertions: 0, deletions: 0 };
    bucket.files++;
    bucket.insertions += file.insertions;
    bucket.deletions += file.deletions;
  }
  return groups;
}

const SCOPE_STOPWORDS = new Set([
  "add", "adds", "fix", "fixes", "feat", "feature", "chore", "docs", "test", "tests",
  "refactor", "perf", "style", "build", "ci", "support", "supports", "update", "updates",
  "improve", "improves", "allow", "enable", "disable", "remove", "drop", "keep", "use",
  "show", "hide", "make", "handle", "prevent", "avoid", "ensure", "check", "read", "write",
  "sync", "with", "from", "into", "when", "only", "more", "some", "each", "over", "under",
  "after", "before", "instead", "without", "across", "based", "using", "their", "them",
  "this", "that", "these", "those", "for", "and", "the", "not", "all", "new", "old", "via",
  "default", "custom", "native", "local", "page", "view", "list", "mode", "file", "files",
  "data", "state", "error", "errors", "issue", "issues", "app", "apps", "cli", "api",
  "config", "settings", "client", "clients", "server", "first", "last", "time", "type",
  "name", "item", "items", "row", "rows", "line", "lines", "key", "keys", "path", "paths",
  "dir", "edit", "open", "close", "load", "save", "run", "set", "get", "include",
  "request", "requests", "output", "input",
]);

const BROAD_SCOPES = new Set([
  "api", "ui", "ux", "db", "database", "ci", "cd", "docs", "test", "tests", "deps",
  "misc", "config", "settings", "refactor", "chore", "perf", "sync", "auth", "security",
  "core", "cli", "web", "app", "apps", "server", "client", "sdk", "i18n", "build",
]);

function parseConventionalScope(title) {
  const m = String(title || "").match(/^[a-z]+\(([^)]+)\)\s*:/i);
  if (!m) return null;
  const raw = m[1].trim().toLowerCase();
  const base = raw.split(/[-_/]/)[0];
  return { raw, base };
}

function extractDomainTokens(text) {
  const tokens = new Set();
  const parts = String(text || "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[^a-zA-Z0-9\u4e00-\u9fff]+/);
  for (const part of parts) {
    const norm = part.toLowerCase();
    if (!norm || norm.length < 3 || /^\d+$/.test(norm) || SCOPE_STOPWORDS.has(norm)) continue;
    tokens.add(norm);
  }
  return tokens;
}

export function buildOverlapSearchQueries(prMeta) {
  const queries = [];
  const seen = new Set();
  const add = (q) => {
    const clean = q.trim().toLowerCase();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    queries.push(clean);
  };
  const scope = parseConventionalScope(prMeta?.title);
  if (scope && !BROAD_SCOPES.has(scope.raw)) {
    add(scope.base.length >= 3 ? scope.base : scope.raw);
  }
  const titleNoPrefix = String(prMeta?.title || "").replace(/^[a-z]+(?:\([^)]+\))?\s*:\s*/i, "");
  for (const tok of extractDomainTokens(titleNoPrefix)) {
    if (queries.length >= 2) break;
    if (tok.length >= 4) add(tok);
  }
  return queries.slice(0, 2);
}

export function findOverlappingOpenPrs(prMeta, openPrs) {
  if (!prMeta || !Array.isArray(openPrs) || openPrs.length === 0) return [];
  const selfNum = Number(prMeta.number);
  const selfScope = parseConventionalScope(prMeta.title);
  const selfTitleNoPrefix = String(prMeta.title || "").replace(/^[a-z]+(?:\([^)]+\))?\s*:\s*/i, "");
  const selfTokens = extractDomainTokens(selfTitleNoPrefix);

  const matches = [];
  const seenNums = new Set();
  for (const cand of openPrs) {
    const num = Number(cand?.number);
    if (!Number.isInteger(num) || num <= 0 || num === selfNum || seenNums.has(num)) continue;
    seenNums.add(num);
    const candScope = parseConventionalScope(cand.title);
    const candTitleNoPrefix = String(cand.title || "").replace(/^[a-z]+(?:\([^)]+\))?\s*:\s*/i, "");
    const candTokens = extractDomainTokens(candTitleNoPrefix);

    const sharedTokens = [];
    for (const t of selfTokens) {
      if (candTokens.has(t)) sharedTokens.push(t);
    }

    let score = 0;
    const reasons = [];

    const sameNarrowScope =
      selfScope &&
      candScope &&
      !BROAD_SCOPES.has(selfScope.raw) &&
      (selfScope.raw === candScope.raw ||
        (selfScope.base.length >= 3 && selfScope.base === candScope.base));

    const sameBroadScope =
      selfScope &&
      candScope &&
      BROAD_SCOPES.has(selfScope.raw) &&
      selfScope.raw === candScope.raw;

    if (sameNarrowScope) {
      score += 4;
      reasons.push(`same scope (${selfScope.raw} ↔ ${candScope.raw})`);
    } else if (sameBroadScope && sharedTokens.length >= 2) {
      score += 2;
      reasons.push(`same scope (${selfScope.raw})`);
    }

    if (sharedTokens.length > 0) {
      score += sharedTokens.length * 1.5;
      reasons.push(`shared terms: ${sharedTokens.slice(0, 5).join(", ")}`);
    }

    const passes =
      sameNarrowScope ||
      (sameBroadScope && sharedTokens.length >= 2) ||
      sharedTokens.length >= 3;

    if (passes) {
      matches.push({
        number: num,
        title: cand.title || "",
        is_draft: Boolean(cand.isDraft),
        url: cand.url || "",
        score,
        reason: reasons.join("; "),
      });
    }
  }

  return matches
    .sort((a, b) => b.score - a.score || a.number - b.number)
    .slice(0, 5)
    .map(({ score: _score, ...rest }) => rest);
}

export function resolveRefExists(repoDir, ref) {
  if (!ref) return false;
  return git(repoDir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFailure: true }).ok;
}

function parseNumstat(stdout) {
  const map = new Map();
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [insStr, delStr, ...rest] = parts;
    const rawPath = rest.join("\t");
    let filePath = rawPath;
    if (rawPath.includes(" => ")) {
      filePath = rawPath.replace(/\{[^{}]*=>\s*([^{}]*)\}/g, "$1").replace(/^.*=>\s*/, "");
    }
    const binary = insStr === "-" || delStr === "-";
    const insertions = binary ? 0 : Number.parseInt(insStr, 10) || 0;
    const deletions = binary ? 0 : Number.parseInt(delStr, 10) || 0;
    map.set(filePath, { insertions, deletions, binary });
  }
  return map;
}

function parseNameStatus(stdout) {
  const entries = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const rawStatus = parts[0];
    const code = rawStatus[0];
    if ((code === "R" || code === "C") && parts.length >= 3) {
      entries.push({ status: code === "R" ? "renamed" : "copied", oldPath: parts[1], path: parts[2] });
    } else if (parts.length >= 2) {
      const statusMap = { A: "added", M: "modified", D: "deleted", T: "typechange" };
      entries.push({ status: statusMap[code] || rawStatus, path: parts[1] });
    }
  }
  return entries;
}

function parseUnifiedDiffStats(diffText) {
  const fileMap = new Map();
  let current = null;
  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      if (m) {
        current = {
          path: m[2],
          oldPath: m[1] !== m[2] ? m[1] : undefined,
          status: "modified",
          insertions: 0,
          deletions: 0,
          binary: false,
          patchLines: [line],
        };
        fileMap.set(current.path, current);
      }
      continue;
    }
    if (!current) continue;
    current.patchLines.push(line);
    if (line.startsWith("new file mode ")) current.status = "added";
    else if (line.startsWith("deleted file mode ")) current.status = "deleted";
    else if (line.startsWith("rename to ")) current.status = "renamed";
    else if (line.startsWith("Binary files ")) current.binary = true;
    else if (line.startsWith("+") && !line.startsWith("+++ ")) current.insertions += 1;
    else if (line.startsWith("-") && !line.startsWith("--- ")) current.deletions += 1;
  }
  return fileMap;
}

function isLikelyBinaryFile(absPath) {
  try {
    const fd = fs.openSync(absPath, "r");
    const buf = Buffer.alloc(4096);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    for (let i = 0; i < bytes; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Parse `git status --porcelain=v1 -z -uall` to preserve exact paths (spaces/unicode)
 * and keep distinct (path, status) pairs when a deleted file is recreated untracked.
 */
function parseWorkspacePorcelainZ(repoRoot, statusZ, numstat) {
  const tokens = statusZ.split("\0");
  const rawFiles = [];
  const seen = new Set();

  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    let filePath = entry.slice(3);
    let oldPath;

    // For renames/copies in -z mode, the next NUL token is the original path
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
      oldPath = tokens[++i];
    }

    if (xy === "??") {
      const key = `${filePath}::untracked`;
      if (seen.has(key)) continue;
      seen.add(key);
      const abs = path.join(repoRoot, filePath);
      let lines = 0;
      let binary = false;
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        binary = isLikelyBinaryFile(abs);
        if (!binary) {
          try {
            const text = fs.readFileSync(abs, "utf8");
            lines = text ? text.split("\n").length - Number(text.endsWith("\n")) : 0;
          } catch {
            lines = 0;
          }
        }
      }
      rawFiles.push({ path: filePath, status: "untracked", insertions: lines, deletions: 0, binary });
      continue;
    }

    let status = "modified";
    if (xy.includes("D")) status = "deleted";
    else if (xy.includes("A")) status = "added";
    else if (xy.includes("R")) status = "renamed";
    else if (xy.includes("C")) status = "copied";

    const key = `${filePath}::${status}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const stats = numstat.get(filePath) || { insertions: 0, deletions: 0, binary: false };
    rawFiles.push({ path: filePath, ...(oldPath ? { oldPath } : {}), status, ...stats });
  }
  return rawFiles;
}

/**
 * Resolve review target (PR / range / commit / workspace) and return structured preview metadata.
 */
export function collectReviewTarget(repoDir, opts, excludePatterns = []) {
  const repoRoot = git(repoDir, ["rev-parse", "--show-toplevel"]).stdout.trim();
  const warnings = [];
  let mode = "workspace";
  let prMeta = null;
  let fromRef = null;
  let toRef = null;
  let commitRef = null;
  let mergeBase = null;
  let headGitRef = null;
  let fallbackDiffMap = null;
  let rawFiles = [];

  if (opts.pr) {
    mode = "pr";
    const parsedPr = parsePrInput(opts.pr);
    const fields = "number,title,body,author,baseRefName,headRefName,baseRefOid,headRefOid,url,additions,deletions,isDraft,state,labels,closingIssuesReferences";
    const ghArgs = ["pr", "view", String(parsedPr.number)];
    if (parsedPr.repo) ghArgs.push("--repo", parsedPr.repo);
    let prRes = runCmd(
      "gh", [...ghArgs, "--json", fields + ",mergeable,mergeStateStatus,statusCheckRollup"],
      repoRoot, { allowFailure: true },
    );
    if (!prRes.ok) {
      prRes = runCmd("gh", [...ghArgs, "--json", fields], repoRoot);
      warnings.push("Mergeability and CI checks unavailable.");
    }
    const prJson = JSON.parse(prRes.stdout);
    const rawBody = prJson.body || "";
    prMeta = {
      number: prJson.number,
      title: prJson.title,
      author: prJson.author?.login || "unknown",
      url: prJson.url,
      state: prJson.state,
      is_draft: Boolean(prJson.isDraft),
      mergeable: prJson.mergeable || "UNKNOWN",
      merge_state_status: prJson.mergeStateStatus || "UNKNOWN",
      ci_checks: summarizeCiChecks(prJson.statusCheckRollup),
      labels: Array.isArray(prJson.labels) ? prJson.labels.map((l) => l.name).filter(Boolean) : [],
      additions: Number(prJson.additions) || 0,
      deletions: Number(prJson.deletions) || 0,
      base_ref: prJson.baseRefName,
      head_ref: prJson.headRefName,
      base_oid: prJson.baseRefOid,
      head_oid: prJson.headRefOid,
      body: rawBody.slice(0, 4000),
      body_truncated: rawBody.length > 4000,
      linked_issues: extractLinkedIssues(prJson),
      overlapping_prs: [],
    };
    prMeta.linked_issue_details = linkedIssueDetails(repoRoot, prMeta, warnings);

    if (!opts.noOverlapCheck) {
      const candidatePool = [];
      for (const term of buildOverlapSearchQueries(prMeta)) {
        const searchArgs = [
          "pr", "list", "--state", "open", "--search", `${term} in:title`,
          "--limit", "50", "--json", "number,title,isDraft,url",
        ];
        if (parsedPr.repo) searchArgs.push("--repo", parsedPr.repo);
        const searchRes = runCmd("gh", searchArgs, repoRoot, { allowFailure: true });
        if (searchRes.ok) {
          try { candidatePool.push(...JSON.parse(searchRes.stdout)); } catch {}
        }
      }
      if (candidatePool.length === 0) {
        const listArgs = ["pr", "list", "--state", "open", "--limit", "100", "--json", "number,title,isDraft,url"];
        if (parsedPr.repo) listArgs.push("--repo", parsedPr.repo);
        const listRes = runCmd("gh", listArgs, repoRoot, { allowFailure: true });
        if (listRes.ok) {
          try { candidatePool.push(...JSON.parse(listRes.stdout)); } catch {}
        }
      }
      prMeta.overlapping_prs = findOverlappingOpenPrs(prMeta, candidatePool);
    }

    // A fork's origin can have an unrelated PR with the same number. Pin both revisions to gh.
    const slug = new URL(prMeta.url).pathname.split("/pull/")[0].toLowerCase();
    const remotes = git(repoRoot, ["remote", "-v"]).stdout.split("\n");
    const remote = remotes.find((line) => {
      const url = line.split(/\s+/)[1]?.replace(/\.git$/, "").replace("github.com:", "github.com/");
      return line.endsWith("(fetch)") && url?.toLowerCase().endsWith("github.com" + slug);
    })?.split(/\s+/)[0] || "origin";
    const ensureCommit = (oid, ref) => {
      if (!resolveRefExists(repoRoot, oid)) {
        git(repoRoot, ["fetch", "--no-tags", remote, ref], { allowFailure: true });
        if (!resolveRefExists(repoRoot, oid)) return null;
      }
      return oid;
    };
    headGitRef = ensureCommit(prMeta.head_oid, `pull/${prMeta.number}/head`);
    const resolvedBase = headGitRef && ensureCommit(prMeta.base_oid, `refs/heads/${prMeta.base_ref}`);

    fromRef = resolvedBase || prJson.baseRefName;
    toRef = headGitRef || prJson.headRefName;

    if (headGitRef && resolvedBase) {
      const mbRes = git(repoRoot, ["merge-base", resolvedBase, headGitRef], { allowFailure: true });
      mergeBase = mbRes.ok ? mbRes.stdout.trim() : resolvedBase;
      const ns = git(repoRoot, ["diff", "--name-status", "-M", `${mergeBase}..${headGitRef}`]).stdout;
      const numstat = parseNumstat(
        git(repoRoot, ["diff", "--numstat", "-M", `${mergeBase}..${headGitRef}`]).stdout,
      );
      rawFiles = parseNameStatus(ns).map((entry) => ({
        ...entry,
        ...(numstat.get(entry.path) || { insertions: 0, deletions: 0, binary: false }),
      }));
    } else {
      warnings.push(headGitRef
        ? "Base unavailable. Using gh pr diff for the patch."
        : "PR head unavailable. Using gh pr diff with a local graph. Verify callers against the PR head.");
      const diffArgs = ["pr", "diff", String(parsedPr.number)];
      if (parsedPr.repo) diffArgs.push("--repo", parsedPr.repo);
      const ghDiff = runCmd("gh", diffArgs, repoRoot).stdout;
      fallbackDiffMap = parseUnifiedDiffStats(ghDiff);
      rawFiles = Array.from(fallbackDiffMap.values()).map(({ patchLines: _, ...rest }) => rest);
    }
  } else if (opts.commit) {
    mode = "commit";
    commitRef = git(repoRoot, ["rev-parse", `${opts.commit}^{commit}`]).stdout.trim();
    headGitRef = commitRef;
    const parentRes = git(repoRoot, ["rev-parse", "--verify", "--quiet", `${commitRef}^`], {
      allowFailure: true,
    });
    fromRef = parentRes.ok ? parentRes.stdout.trim() : null;
    toRef = commitRef;
    const ns = git(repoRoot, ["show", "--format=", "--name-status", "-M", commitRef]).stdout;
    const numstat = parseNumstat(
      git(repoRoot, ["show", "--format=", "--numstat", "-M", commitRef]).stdout,
    );
    rawFiles = parseNameStatus(ns).map((entry) => ({
      ...entry,
      ...(numstat.get(entry.path) || { insertions: 0, deletions: 0, binary: false }),
    }));
  } else if (opts.from || opts.to) {
    mode = "range";
    fromRef = opts.from || "main";
    toRef = opts.to || "HEAD";
    headGitRef = git(repoRoot, ["rev-parse", `${toRef}^{commit}`]).stdout.trim();
    const mbRes = git(repoRoot, ["merge-base", fromRef, headGitRef], { allowFailure: true });
    mergeBase = mbRes.ok ? mbRes.stdout.trim() : fromRef;
    const ns = git(repoRoot, ["diff", "--name-status", "-M", `${mergeBase}..${headGitRef}`]).stdout;
    const numstat = parseNumstat(
      git(repoRoot, ["diff", "--numstat", "-M", `${mergeBase}..${headGitRef}`]).stdout,
    );
    rawFiles = parseNameStatus(ns).map((entry) => ({
      ...entry,
      ...(numstat.get(entry.path) || { insertions: 0, deletions: 0, binary: false }),
    }));
  } else {
    mode = "workspace";
    const hasHead = resolveRefExists(repoRoot, "HEAD");
    const statusZ = git(repoRoot, ["status", "--porcelain=v1", "-z", "-uall"]).stdout;
    const numstat = hasHead
      ? parseNumstat(git(repoRoot, ["diff", "--numstat", "HEAD"]).stdout)
      : parseNumstat(git(repoRoot, ["diff", "--cached", "--numstat"]).stdout);
    rawFiles = parseWorkspacePorcelainZ(repoRoot, statusZ, numstat);
  }

  const reviewableFiles = [];
  const excludedFiles = [];

  for (const f of rawFiles) {
    if (f.binary) {
      excludedFiles.push({ path: f.path, status: f.status, reason: "binary file" });
      continue;
    }
    const matchedExclude = matchesAnyGlob(f.path, excludePatterns);
    if (matchedExclude) {
      excludedFiles.push({ path: f.path, status: f.status, reason: `matches exclude: ${matchedExclude}` });
      continue;
    }

    let diffCmd = "";
    if (mode === "pr" || mode === "range") {
      if (mergeBase && headGitRef) {
        diffCmd = `git --no-pager diff --no-ext-diff --no-textconv --no-color ${mergeBase}..${headGitRef} -- "${f.path}"`;
      } else if (prMeta) {
        diffCmd = `gh pr diff ${prMeta.url}`;
      }
    } else if (mode === "commit") {
      diffCmd = `git --no-pager show --no-ext-diff --no-textconv --no-color ${commitRef} -- "${f.path}"`;
    } else if (f.status === "untracked") {
      diffCmd = `cat "${f.path}"`;
    } else if (resolveRefExists(repoRoot, "HEAD")) {
      diffCmd = `git --no-pager diff --no-ext-diff --no-textconv --no-color HEAD -- "${f.path}"`;
    } else {
      diffCmd = `git --no-pager diff --cached --no-ext-diff --no-textconv --no-color -- "${f.path}"`;
    }

    reviewableFiles.push({
      path: f.path,
      ...(f.oldPath ? { old_path: f.oldPath } : {}),
      status: f.status,
      insertions: f.insertions,
      deletions: f.deletions,
      diff_cmd: diffCmd,
    });
  }

  return {
    repo_root: repoRoot,
    mode,
    ...(prMeta ? { pr: prMeta } : {}),
    from: fromRef,
    to: toRef,
    commit: commitRef,
    merge_base: mergeBase,
    head_git_ref: headGitRef,
    diff_composition: diffComposition(reviewableFiles),
    reviewable_files: reviewableFiles,
    excluded_files: excludedFiles,
    warnings,
    _fallbackDiffMap: fallbackDiffMap,
  };
}

/**
 * List repository files at the target snapshot using git (respects .gitignore and any monorepo layout).
 */
export function listRepoFiles(target) {
  let raw = "";
  if (target.mode !== "workspace" && target.head_git_ref) {
    raw = git(target.repo_root, ["ls-tree", "-r", "--name-only", "-z", target.head_git_ref]).stdout;
  } else {
    const res = git(target.repo_root, ["ls-files", "-co", "--exclude-standard", "-z"], {
      allowFailure: true,
    });
    if (res.ok) raw = res.stdout;
  }
  const files = raw
    .split("\0")
    .filter(Boolean)
    .map((p) => p.replace(/\\/g, "/"));
  return Array.from(new Set(files)).sort();
}

// Read unchanged callers and module configs from the same snapshot as changed files.
// Batch by file count to avoid a Git process per file and cap temporary buffer use.
export function readGraphFiles(target, paths) {
  const files = new Map();
  if (!target.head_git_ref) {
    for (const rel of paths) readFileAtTarget(target, rel, files);
    return files;
  }
  for (let i = 0; i < paths.length; i += 256) {
    const batch = paths.slice(i, i + 256).filter((rel) => !rel.includes("\n"));
    if (!batch.length) continue;
    const data = execFileSync("git", ["cat-file", "--batch"], {
      cwd: target.repo_root,
      input: batch.map((rel) => `${target.head_git_ref}:${rel}\n`).join(""),
      maxBuffer: 128 * 1024 * 1024,
    });
    let offset = 0;
    for (const rel of batch) {
      const end = data.indexOf(10, offset);
      const header = data.toString("utf8", offset, end).match(/^\w+ blob (\d+)$/);
      if (!header) throw new Error(`Could not read ${target.head_git_ref}:${rel}`);
      offset = end + 1 + Number(header[1]);
      files.set(rel, data.toString("utf8", end + 1, offset));
      offset++;
    }
  }
  for (const rel of paths) if (!files.has(rel)) readFileAtTarget(target, rel, files);
  return files;
}

/**
 * Read file text at the target snapshot without modifying the working tree.
 */
export function readFileAtTarget(target, relPath, cache = new Map()) {
  if (cache.has(relPath)) return cache.get(relPath);
  let content = null;
  if (target.mode === "workspace" || !target.head_git_ref) {
    const abs = path.join(target.repo_root, relPath);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      try {
        content = fs.readFileSync(abs, "utf8");
      } catch {
        content = null;
      }
    }
  } else {
    const res = git(target.repo_root, ["show", `${target.head_git_ref}:${relPath}`], {
      allowFailure: true,
    });
    if (res.ok) content = res.stdout;
  }
  cache.set(relPath, content);
  return content;
}

/**
 * Get zero-context unified diff for a file and extract changed line ranges and +/- text.
 */
export function getFileDiffInfo(target, fileEntry) {
  const relPath = fileEntry.path;
  let patch = "";

  if (fileEntry.status === "untracked") {
    const content = readFileAtTarget(target, relPath);
    const lines = content ? content.split("\n") : [];
    return {
      patch: content || "",
      added_lines: lines.length > 0 ? [{ start: 1, end: lines.length }] : [],
      removed_lines: [],
      added_text: lines,
      removed_text: [],
    };
  }

  if (target._fallbackDiffMap && target._fallbackDiffMap.has(relPath)) {
    patch = target._fallbackDiffMap.get(relPath).patchLines.join("\n");
  } else if ((target.mode === "pr" || target.mode === "range") && target.merge_base && target.head_git_ref) {
    patch = git(
      target.repo_root,
      ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U0", `${target.merge_base}..${target.head_git_ref}`, "--", relPath],
      { allowFailure: true },
    ).stdout;
  } else if (target.mode === "commit" && target.commit) {
    patch = git(
      target.repo_root,
      ["show", "--format=", "--no-ext-diff", "--no-textconv", "--no-color", "-U0", target.commit, "--", relPath],
      { allowFailure: true },
    ).stdout;
  } else if (target.mode === "workspace") {
    const args = resolveRefExists(target.repo_root, "HEAD")
      ? ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U0", "HEAD", "--", relPath]
      : ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", "-U0", "--", relPath];
    patch = git(target.repo_root, args, { allowFailure: true }).stdout;
  }

  const addedRanges = [];
  const removedRanges = [];
  const addedText = [];
  const removedText = [];

  for (const line of patch.split("\n")) {
    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      const oldStart = Number(hunk[1]);
      const oldCount = hunk[2] === undefined ? 1 : Number(hunk[2]);
      const newStart = Number(hunk[3]);
      const newCount = hunk[4] === undefined ? 1 : Number(hunk[4]);
      if (newCount > 0) {
        addedRanges.push({ start: newStart, end: newStart + newCount - 1 });
      } else {
        addedRanges.push({ start: Math.max(1, newStart), end: Math.max(1, newStart) });
      }
      if (oldCount > 0) {
        removedRanges.push({ start: oldStart, end: oldStart + oldCount - 1 });
      }
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++ ")) {
      addedText.push(line.slice(1));
    } else if (line.startsWith("-") && !line.startsWith("--- ")) {
      removedText.push(line.slice(1));
    }
  }

  return {
    patch,
    added_lines: addedRanges,
    removed_lines: removedRanges,
    added_text: addedText,
    removed_text: removedText,
  };
}
