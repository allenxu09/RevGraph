import path from "node:path";
import { dedupeImports, stripCommentsKeepLines } from "./common.mjs";

function findPythonBlockEndLine(lines, startIdx) {
  const baseIndent = lines[startIdx].match(/^(\s*)/)[1].length;
  let lastBodyLine = startIdx + 1;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim()) continue;
    const indent = raw.match(/^(\s*)/)[1].length;
    if (indent <= baseIndent) break;
    lastBodyLine = i + 1;
  }
  return lastBodyLine;
}

function findHeaderEndLine(lines, startIdx) {
  let parens = 0;
  for (let i = startIdx; i < Math.min(lines.length, startIdx + 12); i++) {
    const line = lines[i];
    for (let c = 0; c < line.length; c++) {
      if (line[c] === "(" || line[c] === "[") parens++;
      else if (line[c] === ")" || line[c] === "]") parens = Math.max(0, parens - 1);
      else if (line[c] === ":" && parens === 0) return i + 1;
    }
  }
  return startIdx + 1;
}

/**
 * Resolve a Python module path (absolute or relative) to repo file path(s).
 */
function resolvePythonModule(fromFile, dotCount, modName, importedNames, fileSet) {
  const targets = [];
  const tryModulePath = (basePath) => {
    const norm = basePath.replace(/^\/+/, "");
    if (!norm) return null;
    if (fileSet.has(`${norm}.py`)) return `${norm}.py`;
    if (fileSet.has(`${norm}/__init__.py`)) return `${norm}/__init__.py`;
    return null;
  };

  let baseDirs = [];
  if (dotCount > 0) {
    let dir = path.posix.dirname(fromFile);
    if (dir === ".") dir = "";
    for (let i = 1; i < dotCount; i++) {
      dir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
    }
    baseDirs = [dir];
  } else {
    // Support standard root layout and src/ layout (and monorepo package root)
    baseDirs = ["", "src"];
    const parts = fromFile.split("/");
    if (parts.length >= 3) baseDirs.push(parts[0]);
  }

  const modSlashes = modName ? modName.replace(/\./g, "/") : "";

  for (const root of baseDirs) {
    const prefix = root ? `${root}/` : "";
    if (modSlashes) {
      const direct = tryModulePath(`${prefix}${modSlashes}`);
      if (direct) {
        targets.push({ target: direct, symbols: importedNames });
        // Also resolve submodule imports like `from pkg import submod`
        if (direct.endsWith("/__init__.py")) {
          for (const sym of importedNames) {
            const sub = tryModulePath(`${prefix}${modSlashes}/${sym}`);
            if (sub) targets.push({ target: sub, symbols: [] });
          }
        }
        return targets;
      }
    } else if (dotCount > 0) {
      // `from . import foo, bar`
      for (const sym of importedNames) {
        const sub = tryModulePath(`${prefix}${sym}`);
        if (sub) targets.push({ target: sub, symbols: [] });
      }
      const initFile = tryModulePath(root);
      if (initFile && targets.length === 0) {
        targets.push({ target: initFile, symbols: importedNames });
      }
      if (targets.length > 0) return targets;
    }
  }
  return targets;
}

export function parsePythonFile(relPath, content, fileSet) {
  const clean = stripCommentsKeepLines(content, "python");
  const lines = clean.split("\n");
  const imports = [];
  const symbols = [];

  // `from ... import ...` (single-line or parenthesized multi-line)
  const fromRe = /(?:^|\n)[ \t]*from\s+(\.*)(\w+(?:\.\w+)*)?\s+import\s+(?:\(([\s\S]*?)\)|([^\n;]+))/g;
  for (const m of clean.matchAll(fromRe)) {
    const dotCount = (m[1] || "").length;
    const modName = m[2] || "";
    const rawList = (m[3] || m[4] || "").replace(/\\\n/g, " ");
    const names = rawList
      .split(",")
      .map((s) => s.trim().split(/\s+as\s+/)[0]?.trim())
      .filter((s) => s && s !== "*" && /^[A-Za-z_]\w*$/.test(s));
    for (const resolved of resolvePythonModule(relPath, dotCount, modName, names, fileSet)) {
      if (resolved.target !== relPath) {
        imports.push({ target: resolved.target, symbols: resolved.symbols, kind: "import" });
      }
    }
  }

  // `import a.b, c as d`
  const impRe = /(?:^|\n)[ \t]*import\s+([^\n;]+)/g;
  for (const m of clean.matchAll(impRe)) {
    for (const part of m[1].split(",")) {
      const modName = part.trim().split(/\s+as\s+/)[0]?.trim();
      if (!modName || !/^[A-Za-z_][\w.]*$/.test(modName)) continue;
      for (const resolved of resolvePythonModule(relPath, 0, modName, [], fileSet)) {
        if (resolved.target !== relPath) {
          imports.push({ target: resolved.target, symbols: [], kind: "import" });
        }
      }
    }
  }

  // Top-level classes, functions, and class methods
  let currentClass = null;
  let classEndLine = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i + 1 > classEndLine) currentClass = null;

    const clsMatch = line.match(/^class\s+([A-Za-z_]\w*)/);
    if (clsMatch) {
      const endLine = findPythonBlockEndLine(lines, i);
      const sigEnd = findHeaderEndLine(lines, i);
      currentClass = clsMatch[1];
      classEndLine = endLine;
      symbols.push({
        name: clsMatch[1],
        shortName: clsMatch[1],
        kind: "class",
        exported: !clsMatch[1].startsWith("_"),
        startLine: i + 1,
        sigEndLine: sigEnd,
        endLine,
      });
      continue;
    }

    const fnMatch = line.match(/^([ \t]*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
    if (fnMatch) {
      const indent = fnMatch[1].length;
      const fnName = fnMatch[2];
      // Track top-level functions and direct methods inside top-level classes
      if (indent === 0 || (currentClass && indent > 0 && indent <= 4)) {
        const endLine = findPythonBlockEndLine(lines, i);
        const sigEnd = findHeaderEndLine(lines, i);
        const isMethod = indent > 0 && Boolean(currentClass);
        symbols.push({
          name: isMethod ? `${currentClass}.${fnName}` : fnName,
          shortName: fnName,
          kind: isMethod ? "method" : "def",
          exported: !fnName.startsWith("_"),
          startLine: i + 1,
          sigEndLine: sigEnd,
          endLine,
        });
      }
    }
  }

  return {
    lang: "python",
    imports: dedupeImports(imports),
    symbols,
  };
}
