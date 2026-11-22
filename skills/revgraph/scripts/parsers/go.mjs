import fs from "node:fs";
import path from "node:path";
import { dedupeImports, findBraceBlockEndLine, stripCommentsKeepLines } from "./common.mjs";

/**
 * Index all go.mod files and Go package directories in the repo.
 */
export function buildGoModuleIndex(repoRoot, allFiles) {
  const modules = [];
  for (const rel of allFiles) {
    if (rel === "go.mod" || rel.endsWith("/go.mod")) {
      const abs = path.join(repoRoot, rel);
      if (!fs.existsSync(abs)) continue;
      try {
        const text = fs.readFileSync(abs, "utf8");
        const m = text.match(/^\s*module\s+([^\s]+)/m);
        if (m) {
          const dir = path.posix.dirname(rel);
          modules.push({ modulePath: m[1].replace(/^"|"$/g, ""), dir: dir === "." ? "" : dir });
        }
      } catch {
        // Ignore unreadable go.mod
      }
    }
  }
  modules.sort((a, b) => b.modulePath.length - a.modulePath.length);

  // Map directory -> non-test .go files in that package
  const pkgFiles = new Map();
  for (const rel of allFiles) {
    if (!rel.endsWith(".go") || rel.endsWith("_test.go")) continue;
    const dir = path.posix.dirname(rel);
    const key = dir === "." ? "" : dir;
    if (!pkgFiles.has(key)) pkgFiles.set(key, []);
    pkgFiles.get(key).push(rel);
  }
  return { modules, pkgFiles };
}

function resolveGoImport(importPath, goIndex) {
  for (const mod of goIndex.modules) {
    if (importPath === mod.modulePath || importPath.startsWith(`${mod.modulePath}/`)) {
      const sub = importPath.slice(mod.modulePath.length).replace(/^\//, "");
      const targetDir = mod.dir ? (sub ? `${mod.dir}/${sub}` : mod.dir) : sub;
      return goIndex.pkgFiles.get(targetDir) || [];
    }
  }
  return [];
}

export function parseGoFile(relPath, content, goIndex) {
  const clean = stripCommentsKeepLines(content, "go");
  const lines = clean.split("\n");
  const imports = [];
  const symbols = [];

  // Grouped import (...)
  const groupRe = /(?:^|\n)\s*import\s*\(([\s\S]*?)\)/g;
  for (const m of clean.matchAll(groupRe)) {
    for (const line of m[1].split("\n")) {
      const spec = line.match(/"([^"]+)"/);
      if (!spec) continue;
      for (const target of resolveGoImport(spec[1], goIndex)) {
        if (target !== relPath) imports.push({ target, symbols: [], kind: "import" });
      }
    }
  }

  // Single-line import "pkg" or import alias "pkg"
  const singleRe = /(?:^|\n)\s*import\s+(?:[A-Za-z0-9_.]+\s+)?"([^"]+)"/g;
  for (const m of clean.matchAll(singleRe)) {
    for (const target of resolveGoImport(m[1], goIndex)) {
      if (target !== relPath) imports.push({ target, symbols: [], kind: "import" });
    }
  }

  // Functions, methods, and types
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const methodMatch = line.match(/^func\s*\([^)]*?([A-Za-z_]\w*)\s*\)\s*([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/);
    if (methodMatch) {
      const endLine = findBraceBlockEndLine(lines, i, 400);
      const recv = methodMatch[1];
      const fnName = methodMatch[2];
      symbols.push({
        name: `${recv}.${fnName}`,
        shortName: fnName,
        kind: "method",
        exported: /^[A-Z]/.test(fnName),
        startLine: i + 1,
        sigEndLine: i + 1,
        endLine,
      });
      continue;
    }

    const fnMatch = line.match(/^func\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\(/);
    if (fnMatch) {
      const endLine = findBraceBlockEndLine(lines, i, 400);
      const fnName = fnMatch[1];
      symbols.push({
        name: fnName,
        shortName: fnName,
        kind: "func",
        exported: /^[A-Z]/.test(fnName),
        startLine: i + 1,
        sigEndLine: i + 1,
        endLine,
      });
      continue;
    }

    const typeMatch = line.match(/^type\s+([A-Za-z_]\w*)\s+(?:\[[^\]]*\]\s*)?(struct|interface|\S+)/);
    if (typeMatch) {
      const endLine = findBraceBlockEndLine(lines, i, 250);
      const typeName = typeMatch[1];
      const kind = typeMatch[2] === "struct" || typeMatch[2] === "interface" ? typeMatch[2] : "type";
      symbols.push({
        name: typeName,
        shortName: typeName,
        kind,
        exported: /^[A-Z]/.test(typeName),
        startLine: i + 1,
        sigEndLine: i + 1,
        endLine,
      });
    }
  }

  return {
    lang: "go",
    pkgDir: path.posix.dirname(relPath),
    imports: dedupeImports(imports),
    symbols,
  };
}
