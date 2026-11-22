import fs from "node:fs";
import path from "node:path";
import { dedupeImports, findBraceBlockEndLine, stripCommentsKeepLines } from "./common.mjs";
import { extractTsTauri } from "./tauri.mjs";

/**
 * Load tsconfig/jsconfig path aliases across root and monorepo subpackages.
 */
export function buildTsAliasIndex(repoRoot, allFiles) {
  const configs = [];
  const configFiles = allFiles.filter((f) => /(^|\/)(?:ts|js)config\.json$/.test(f));

  for (const rel of configFiles) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) continue;
    try {
      const stripped = stripCommentsKeepLines(fs.readFileSync(abs, "utf8"), "ts");
      // Remove trailing commas valid in JSONC tsconfig files
      const jsonText = stripped.replace(/,\s*([}\]])/g, "$1");
      const parsed = JSON.parse(jsonText);
      const co = parsed?.compilerOptions || {};
      const pathsCfg = co.paths || {};
      const dir = path.posix.dirname(rel);
      const baseDir = dir === "." ? "" : `${dir}/`;
      const baseUrl = co.baseUrl ? path.posix.normalize(path.posix.join(baseDir, co.baseUrl)) : baseDir;
      const basePrefix = baseUrl && baseUrl !== "." ? `${baseUrl.replace(/\/$/, "")}/` : "";
      const aliases = [];
      for (const [k, vals] of Object.entries(pathsCfg)) {
        if (!Array.isArray(vals) || vals.length === 0) continue;
        const prefix = k.replace(/\*$/, "");
        const targetRaw = String(vals[0]).replace(/\*$/, "").replace(/^\.\//, "");
        const target = path.posix.normalize(`${basePrefix}${targetRaw}`).replace(/^\.\//, "");
        aliases.push({ prefix, target: target.endsWith("/") ? target : `${target}/` });
      }
      if (aliases.length > 0) {
        configs.push({ dir: baseDir, aliases });
      }
    } catch {
      // Skip malformed tsconfig
    }
  }

  // Deepest config directory first so nearest monorepo package tsconfig wins
  configs.sort((a, b) => b.dir.length - a.dir.length);
  return configs;
}

function getAliasesForFile(relPath, aliasIndex) {
  for (const cfg of aliasIndex) {
    if (!cfg.dir || relPath.startsWith(cfg.dir)) return cfg.aliases;
  }
  return [{ prefix: "@/", target: "src/" }];
}

function resolveTsSpecifier(fromFile, spec, fileSet, aliases) {
  let candidateBase = null;
  if (spec.startsWith(".")) {
    candidateBase = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  } else {
    for (const al of aliases) {
      if (spec.startsWith(al.prefix)) {
        candidateBase = path.posix.normalize(al.target + spec.slice(al.prefix.length));
        break;
      }
    }
  }
  if (!candidateBase) return null;

  const stripped = candidateBase.replace(/\.(js|jsx|mjs|cjs)$/, "");
  const tryList = [
    candidateBase,
    `${candidateBase}.ts`,
    `${candidateBase}.tsx`,
    `${candidateBase}.d.ts`,
    `${candidateBase}.js`,
    `${candidateBase}.jsx`,
    `${candidateBase}.mjs`,
    `${candidateBase}.cjs`,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mjs`,
    `${candidateBase}/index.ts`,
    `${candidateBase}/index.tsx`,
    `${candidateBase}/index.js`,
    `${candidateBase}/index.mjs`,
  ];
  for (const cand of tryList) {
    if (fileSet.has(cand)) return cand;
  }
  return null;
}

export function parseTsFile(relPath, content, fileSet, aliasIndex, { enableTauri = false } = {}) {
  const clean = stripCommentsKeepLines(content, "ts");
  const lines = clean.split("\n");
  const aliases = getAliasesForFile(relPath, aliasIndex);
  const imports = [];
  const symbols = [];

  // Static imports & re-exports
  const importRe = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?([\s\S]*?)\s+from\s+["']([^"']+)["']/g;
  for (const m of clean.matchAll(importRe)) {
    const resolved = resolveTsSpecifier(relPath, m[2], fileSet, aliases);
    if (resolved && resolved !== relPath) {
      const clause = m[1] || "";
      const names = [];
      const braceMatch = clause.match(/\{([^}]+)\}/);
      if (braceMatch) {
        for (const part of braceMatch[1].split(",")) {
          const cleaned = part.replace(/\btype\b/g, "").trim();
          const orig = cleaned.split(/\s+as\s+/)[0]?.trim();
          if (orig && /^[A-Za-z_$][\w$]*$/.test(orig)) names.push(orig);
        }
      }
      imports.push({ target: resolved, symbols: names, kind: "import" });
    }
  }

  // Side-effect imports, dynamic import(), and CommonJS require()
  const dynRe =
    /(?:\bimport\s*\(\s*["']([^"']+)["']\s*\)|\brequire\s*\(\s*["']([^"']+)["']\s*\)|(?:^|\n)\s*import\s+["']([^"']+)["'])/g;
  for (const m of clean.matchAll(dynRe)) {
    const spec = m[1] || m[2] || m[3];
    const resolved = resolveTsSpecifier(relPath, spec, fileSet, aliases);
    if (resolved && resolved !== relPath) {
      imports.push({ target: resolved, symbols: [], kind: "import" });
    }
  }

  // Top-level symbol definitions
  // shortcut: regex/brace scanner misses nested arrow helpers or decorator-wrapped exports; upgrade to AST if precision gaps appear
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s/.test(line)) continue;

    const fnMatch = line.match(
      /^(export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/,
    );
    if (fnMatch) {
      const endLine = findBraceBlockEndLine(lines, i);
      let sigEnd = Math.min(endLine, i + 1);
      for (let s = i; s < Math.min(lines.length, i + 8); s++) {
        if (lines[s].includes("{")) {
          sigEnd = s + 1;
          break;
        }
      }
      symbols.push({
        name: fnMatch[2],
        shortName: fnMatch[2],
        kind: "function",
        exported: Boolean(fnMatch[1]),
        startLine: i + 1,
        sigEndLine: sigEnd,
        endLine,
      });
      continue;
    }

    const typeMatch = line.match(
      /^(export\s+)?(?:default\s+)?(class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
    );
    if (typeMatch) {
      const endLine = findBraceBlockEndLine(lines, i, 250);
      symbols.push({
        name: typeMatch[3],
        shortName: typeMatch[3],
        kind: typeMatch[2],
        exported: Boolean(typeMatch[1]),
        startLine: i + 1,
        sigEndLine: i + 1,
        endLine,
      });
      continue;
    }

    const constMatch = line.match(/^(export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=/);
    if (constMatch) {
      const endLine = findBraceBlockEndLine(lines, i, 300);
      symbols.push({
        name: constMatch[2],
        shortName: constMatch[2],
        kind: "const",
        exported: Boolean(constMatch[1]),
        startLine: i + 1,
        sigEndLine: Math.min(endLine, i + 2),
        endLine,
      });
    }
  }

  const tauri = enableTauri ? extractTsTauri(clean, content) : {};
  return {
    lang: "ts",
    imports: dedupeImports(imports),
    symbols,
    ...tauri,
  };
}
