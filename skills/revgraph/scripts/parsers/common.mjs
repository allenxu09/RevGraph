export const GENERIC_SYMBOLS = new Set([
  "new",
  "default",
  "fmt",
  "from",
  "into",
  "clone",
  "drop",
  "run",
  "init",
  "get",
  "set",
  "id",
  "name",
  "type",
  "value",
  "Value",
  "Error",
  "Item",
  "Output",
  "Target",
  "Result",
  "Option",
  "State",
  "Config",
  "Params",
  "Props",
  "Response",
  "Request",
  "deserialize",
  "serialize",
  "data",
  "error",
  "index",
  "main",
  "test",
  "tests",
  "render",
  "handle",
  "update",
  "delete",
  "create",
  "build",
  "parse",
  "load",
  "save",
  "String",
  "Close",
  "Read",
  "Write",
  "__init__",
  "__str__",
  "__repr__",
]);

export function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

export function dedupeImports(list) {
  const byTarget = new Map();
  for (const item of list) {
    if (!byTarget.has(item.target)) {
      byTarget.set(item.target, {
        target: item.target,
        symbols: new Set(item.symbols || []),
        kind: item.kind,
      });
    } else {
      const existing = byTarget.get(item.target);
      for (const s of item.symbols || []) existing.symbols.add(s);
    }
  }
  return Array.from(byTarget.values()).map((x) => ({
    target: x.target,
    symbols: Array.from(x.symbols),
    kind: x.kind,
  }));
}

export function findBraceBlockEndLine(lines, startLineIdx, maxScan = 500) {
  let depth = 0;
  let seenOpen = false;
  const endLimit = Math.min(lines.length, startLineIdx + maxScan);
  for (let i = startLineIdx; i < endLimit; i++) {
    const line = lines[i];
    for (let c = 0; c < line.length; c++) {
      if (line[c] === "{") {
        depth++;
        seenOpen = true;
      } else if (line[c] === "}") {
        depth--;
        if (seenOpen && depth <= 0) return i + 1;
      } else if (!seenOpen && line[c] === ";") {
        return i + 1;
      }
    }
  }
  return Math.min(lines.length, startLineIdx + 1);
}

/**
 * Strip comments while preserving exact line count and string literals.
 * lang: "ts" | "rust" | "go" | "python"
 */
export function stripCommentsKeepLines(code, lang) {
  if (lang === "python") return stripPythonComments(code);
  const out = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const ch = code[i];
    const next = code[i + 1];

    // Rust raw strings: r"...", r#"..."#, br#"..."#
    if (lang === "rust" && (ch === "r" || (ch === "b" && next === "r"))) {
      let j = ch === "b" ? i + 2 : i + 1;
      let hashes = 0;
      while (j < len && code[j] === "#") {
        hashes++;
        j++;
      }
      if (j < len && code[j] === '"') {
        out.push(code.slice(i, j + 1));
        i = j + 1;
        const closing = '"' + "#".repeat(hashes);
        const endIdx = code.indexOf(closing, i);
        if (endIdx === -1) {
          out.push(code.slice(i));
          break;
        }
        out.push(code.slice(i, endIdx + closing.length));
        i = endIdx + closing.length;
        continue;
      }
    }

    // Double-quoted strings
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (code[j] === "\\") {
          j += 2;
          continue;
        }
        if (code[j] === '"') {
          j++;
          break;
        }
        j++;
      }
      out.push(code.slice(i, j));
      i = j;
      continue;
    }

    // Go raw backtick string (no backslash escapes)
    if (lang === "go" && ch === "`") {
      const endIdx = code.indexOf("`", i + 1);
      if (endIdx === -1) {
        out.push(code.slice(i));
        break;
      }
      out.push(code.slice(i, endIdx + 1));
      i = endIdx + 1;
      continue;
    }

    // TS/JS single-quoted & template strings
    if (lang === "ts" && (ch === "'" || ch === "`")) {
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (code[j] === "\\") {
          j += 2;
          continue;
        }
        if (code[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      out.push(code.slice(i, j));
      i = j;
      continue;
    }

    // Rust/Go char literals (avoid swallowing Rust lifetimes like 'a or 'static)
    if ((lang === "rust" || lang === "go") && ch === "'") {
      if (next === "\\" && i + 3 < len) {
        const endChar = code.indexOf("'", i + 2);
        if (endChar !== -1 && endChar - i <= 8) {
          out.push(code.slice(i, endChar + 1));
          i = endChar + 1;
          continue;
        }
      } else if (i + 2 < len && code[i + 2] === "'" && next !== "\n") {
        out.push(code.slice(i, i + 3));
        i += 3;
        continue;
      }
    }

    // Line comment
    if (ch === "/" && next === "/") {
      let j = i + 2;
      while (j < len && code[j] !== "\n") j++;
      out.push(" ".repeat(j - i));
      i = j;
      continue;
    }

    // Block comment (nested in Rust)
    if (ch === "/" && next === "*") {
      let depth = 1;
      let j = i + 2;
      out.push("  ");
      while (j < len && depth > 0) {
        if (lang === "rust" && code[j] === "/" && code[j + 1] === "*") {
          depth++;
          out.push("  ");
          j += 2;
        } else if (code[j] === "*" && code[j + 1] === "/") {
          depth--;
          out.push("  ");
          j += 2;
        } else {
          out.push(code[j] === "\n" ? "\n" : " ");
          j++;
        }
      }
      i = j;
      continue;
    }

    out.push(ch);
    i++;
  }
  return out.join("");
}

function stripPythonComments(code) {
  const out = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const ch = code[i];
    // Triple-quoted strings
    if ((ch === '"' || ch === "'") && code[i + 1] === ch && code[i + 2] === ch) {
      const q3 = ch.repeat(3);
      let j = i + 3;
      while (j < len) {
        if (code[j] === "\\") {
          j += 2;
          continue;
        }
        if (code.startsWith(q3, j)) {
          j += 3;
          break;
        }
        j++;
      }
      out.push(code.slice(i, j));
      i = j;
      continue;
    }
    // Single/double quoted strings
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < len && code[j] !== "\n") {
        if (code[j] === "\\") {
          j += 2;
          continue;
        }
        if (code[j] === ch) {
          j++;
          break;
        }
        j++;
      }
      out.push(code.slice(i, j));
      i = j;
      continue;
    }
    // # comment
    if (ch === "#") {
      let j = i + 1;
      while (j < len && code[j] !== "\n") j++;
      out.push(" ".repeat(j - i));
      i = j;
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}
