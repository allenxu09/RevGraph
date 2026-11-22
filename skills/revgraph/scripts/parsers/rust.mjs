import path from "node:path";
import { dedupeImports, findBraceBlockEndLine, stripCommentsKeepLines } from "./common.mjs";
import { extractRustTauri } from "./tauri.mjs";

/**
 * Expand nested Rust `use` paths like `crate::a::{b, c::{d, e as f}}`.
 */
function expandRustUseTree(expr) {
  const s = expr.trim().replace(/;$/, "").trim();
  if (!s) return [];
  const braceIdx = s.indexOf("{");
  if (braceIdx === -1) {
    const noAlias = s.replace(/\s+as\s+[A-Za-z0-9_]+$/, "").trim();
    return noAlias ? [noAlias] : [];
  }
  const prefix = s.slice(0, braceIdx).trim().replace(/::$/, "");
  let depth = 0;
  let endIdx = -1;
  for (let i = braceIdx; i < s.length; i++) {
    if (s[i] === "{") depth++;
    else if (s[i] === "}") {
      depth--;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }
  if (endIdx === -1) return [];
  const inner = s.slice(braceIdx + 1, endIdx);
  const parts = [];
  let d = 0;
  let cur = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "{") d++;
    else if (ch === "}") d--;
    if (ch === "," && d === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());

  const expanded = [];
  for (const p of parts) {
    for (const sub of expandRustUseTree(p)) {
      if (sub === "self") {
        if (prefix) expanded.push(prefix);
      } else if (prefix) {
        expanded.push(`${prefix}::${sub}`);
      } else {
        expanded.push(sub);
      }
    }
  }
  return expanded;
}

/**
 * Auto-detect Rust crate roots (src/lib.rs, src/main.rs, crates/*\/src/lib.rs, src-tauri/src/lib.rs, etc.)
 * so single crates, Cargo workspaces, and Tauri repos all resolve `crate::` accurately.
 */
export function buildRustModuleIndex(rustFiles) {
  const crateRoots = new Set();
  for (const rel of rustFiles) {
    const base = path.posix.basename(rel);
    if (base === "lib.rs" || base === "main.rs") {
      const dir = path.posix.dirname(rel);
      crateRoots.add(dir === "." ? "" : `${dir}/`);
    }
  }
  if (crateRoots.size === 0) crateRoots.add("src/");

  const sortedRoots = Array.from(crateRoots).sort((a, b) => b.length - a.length);
  const crates = new Map(); // rootPrefix -> { modToFile, fileToMod }
  const fileToCrate = new Map();

  for (const rel of rustFiles) {
    const root = sortedRoots.find((r) => !r || rel.startsWith(r));
    if (root === undefined) continue;
    if (!crates.has(root)) {
      crates.set(root, { modToFile: new Map(), fileToMod: new Map() });
    }
    const { modToFile, fileToMod } = crates.get(root);
    const sub = rel.slice(root.length);
    let modPath = "";
    if (sub === "lib.rs" || sub === "main.rs") {
      modPath = "crate";
    } else if (sub.endsWith("/mod.rs")) {
      modPath = "crate::" + sub.slice(0, -"/mod.rs".length).replace(/\//g, "::");
    } else if (sub.endsWith(".rs")) {
      modPath = "crate::" + sub.slice(0, -".rs".length).replace(/\//g, "::");
    }
    if (!modPath) continue;
    if (!modToFile.has(modPath) || sub === "lib.rs") {
      modToFile.set(modPath, rel);
    }
    fileToMod.set(rel, modPath);
    fileToCrate.set(rel, root);
  }

  return { crates, fileToCrate };
}

function resolveRustPath(fromFile, usePath, rustIndex) {
  const crateRoot = rustIndex.fileToCrate.get(fromFile);
  const crate = crateRoot !== undefined ? rustIndex.crates.get(crateRoot) : null;
  if (!crate) return null;

  const { modToFile, fileToMod } = crate;
  const curMod = fileToMod.get(fromFile) || "crate";
  let normalized = usePath.trim();
  if (normalized.startsWith("::")) normalized = normalized.slice(2);

  if (normalized.startsWith("self::")) {
    normalized = `${curMod}::${normalized.slice("self::".length)}`;
  } else if (normalized.startsWith("super::")) {
    const baseParts = curMod.split("::");
    while (normalized.startsWith("super::")) {
      if (baseParts.length > 1) baseParts.pop();
      normalized = normalized.slice("super::".length);
    }
    normalized = `${baseParts.join("::")}::${normalized}`;
  } else if (!normalized.startsWith("crate::") && normalized !== "crate") {
    return null; // external crate
  }

  const segs = normalized.split("::").filter(Boolean);
  for (let i = segs.length; i >= 2; i--) {
    const cand = segs.slice(0, i).join("::");
    if (modToFile.has(cand)) {
      const sym = segs[i] && segs[i] !== "*" ? segs[i] : null;
      return { target: modToFile.get(cand), symbol: sym };
    }
  }
  return null;
}

export function parseRustFile(relPath, content, fileSet, rustIndex, { enableTauri = false } = {}) {
  const clean = stripCommentsKeepLines(content, "rust");
  const lines = clean.split("\n");
  const imports = [];
  const symbols = [];

  // `mod foo;` declarations
  const modRe = /(?:^|\n)\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z0-9_]+)\s*;/g;
  const dir = path.posix.dirname(relPath);
  const baseNoExt = path.posix.basename(relPath, ".rs");
  for (const m of clean.matchAll(modRe)) {
    const childName = m[1];
    const searchBases =
      baseNoExt === "mod" || baseNoExt === "lib" || baseNoExt === "main"
        ? [dir]
        : [path.posix.join(dir, baseNoExt), dir];
    for (const b of searchBases) {
      const f1 = path.posix.join(b, `${childName}.rs`);
      const f2 = path.posix.join(b, childName, "mod.rs");
      if (fileSet.has(f1)) {
        imports.push({ target: f1, symbols: [], kind: "mod" });
        break;
      }
      if (fileSet.has(f2)) {
        imports.push({ target: f2, symbols: [], kind: "mod" });
        break;
      }
    }
  }

  // `use ...;` statements
  const useRe = /(?:^|\n)\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([\s\S]*?);/g;
  for (const m of clean.matchAll(useRe)) {
    for (const item of expandRustUseTree(m[1])) {
      const resolved = resolveRustPath(relPath, item, rustIndex);
      if (resolved && resolved.target !== relPath) {
        imports.push({
          target: resolved.target,
          symbols: resolved.symbol ? [resolved.symbol] : [],
          kind: "use",
        });
      }
    }
  }

  // Symbols: functions, impl methods, structs, enums, traits, type aliases
  let currentImpl = null;
  let implEndLine = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i + 1 > implEndLine) currentImpl = null;

    const implMatch = line.match(
      /^\s*impl(?:<[^>]*>)?\s+(?:[A-Za-z0-9_:]+(?:<[^>]*>)?\s+for\s+)?([A-Za-z0-9_]+)/,
    );
    if (implMatch) {
      currentImpl = implMatch[1];
      implEndLine = findBraceBlockEndLine(lines, i, 1200);
      continue;
    }

    const fnMatch = line.match(
      /^\s*(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z0-9_]+)/,
    );
    if (fnMatch) {
      const endLine = findBraceBlockEndLine(lines, i, 400);
      const rawName = fnMatch[2];
      let sigEnd = i + 1;
      for (let s = i; s < Math.min(lines.length, i + 12); s++) {
        if (lines[s].includes("{") || lines[s].includes(";")) {
          sigEnd = s + 1;
          break;
        }
      }
      symbols.push({
        name: currentImpl ? `${currentImpl}::${rawName}` : rawName,
        shortName: rawName,
        kind: currentImpl ? "method" : "fn",
        exported: Boolean(fnMatch[1]),
        startLine: i + 1,
        sigEndLine: sigEnd,
        endLine,
      });
      continue;
    }

    const itemMatch = line.match(
      /^\s*(pub(?:\([^)]*\))?\s+)?(struct|enum|trait|type)\s+([A-Za-z0-9_]+)/,
    );
    if (itemMatch) {
      if (itemMatch[2] === "type" && currentImpl) continue;
      const endLine = findBraceBlockEndLine(lines, i, 200);
      symbols.push({
        name: itemMatch[3],
        shortName: itemMatch[3],
        kind: itemMatch[2],
        exported: Boolean(itemMatch[1]),
        startLine: i + 1,
        sigEndLine: i + 1,
        endLine,
      });
    }
  }

  const tauri = enableTauri ? extractRustTauri(clean) : {};
  return {
    lang: "rust",
    imports: dedupeImports(imports),
    symbols,
    ...tauri,
  };
}
