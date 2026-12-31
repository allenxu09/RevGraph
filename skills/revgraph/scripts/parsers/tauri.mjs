import { lineNumberAt } from "./common.mjs";

export function detectTauriRepo(allFiles) {
  return allFiles.some(
    (f) => f === "tauri.conf.json" || f.endsWith("/tauri.conf.json") || f.startsWith("src-tauri/") || f.includes("/src-tauri/"),
  );
}

function snakeToCamel(s) {
  return s.replace(/^_+/, "").replace(/_([a-zA-Z0-9])/g, (_, ch) => ch.toUpperCase());
}

function parseRustParams(paramStr, renameAll) {
  const params = [];
  let depth = 0;
  let cur = "";
  const parts = [];
  for (let i = 0; i < paramStr.length; i++) {
    const c = paramStr[i];
    if ("<([".includes(c)) depth++;
    else if (">)]".includes(c)) depth = Math.max(0, depth - 1);
    if (c === "," && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else {
      cur += c;
    }
  }
  if (cur.trim()) parts.push(cur.trim());

  for (const part of parts) {
    const cleaned = part.replace(/#\[[^\]]+\]\s*/g, "").trim();
    const colonIdx = cleaned.indexOf(":");
    if (colonIdx === -1) continue;
    const rawName = cleaned.slice(0, colonIdx).replace(/\bmut\b/g, "").trim();
    const typeStr = cleaned.slice(colonIdx + 1).trim();
    if (
      /\b(?:State|AppHandle|Window|WebviewWindow|Runtime|Channel|HeaderMap|Request)\b/.test(typeStr) ||
      rawName === "self"
    ) {
      continue;
    }
    const isOptional = /^Option\s*</.test(typeStr);
    const jsName = renameAll === "snake_case" ? rawName.replace(/^_+/, "") : snakeToCamel(rawName);
    params.push({ rustName: rawName, jsName, optional: isOptional, type: typeStr.slice(0, 60) });
  }
  return params;
}

export function extractTsTauri(clean, rawContent) {
  const tauriInvokes = [];
  const tauriListens = [];
  const tauriEmits = [];

  const invokeRe =
    /\binvoke\s*(?:<[\s\S]{0,180}?>)?\s*\(\s*["'`]([A-Za-z0-9_]+)["'`]\s*(?:,\s*([\s\S]{0,300}?))?\)/g;
  for (const m of clean.matchAll(invokeRe)) {
    const cmd = m[1];
    const argSnippet = m[2] ? m[2].trim() : "";
    let argKeys = null;
    let hasSpread = false;
    if (argSnippet.startsWith("{")) {
      let depth = 0;
      let endIdx = -1;
      for (let i = 0; i < argSnippet.length; i++) {
        if (argSnippet[i] === "{") depth++;
        else if (argSnippet[i] === "}") {
          depth--;
          if (depth === 0) {
            endIdx = i;
            break;
          }
        }
      }
      const body = endIdx > 0 ? argSnippet.slice(1, endIdx) : argSnippet.slice(1);
      if (body.includes("...")) {
        hasSpread = true;
      } else {
        argKeys = [];
        let d = 0;
        let cur = "";
        for (let i = 0; i < body.length; i++) {
          const c = body[i];
          if ("({[".includes(c)) d++;
          else if (")}]".includes(c)) d--;
          if (c === "," && d === 0) {
            const keyM = cur.trim().match(/^([A-Za-z_$][\w$]*)\s*(?::|$)/);
            if (keyM) argKeys.push(keyM[1]);
            cur = "";
          } else {
            cur += c;
          }
        }
        const lastKey = cur.trim().match(/^([A-Za-z_$][\w$]*)\s*(?::|$)/);
        if (lastKey) argKeys.push(lastKey[1]);
      }
    }
    tauriInvokes.push({ command: cmd, line: lineNumberAt(clean, m.index), argKeys, hasSpread });
  }

  const listenRe = /\b(?:listen|once)\s*(?:<[^>]{0,120}>)?\s*\(\s*["'`]([A-Za-z0-9_.:-]+)["'`]/g;
  for (const m of clean.matchAll(listenRe)) {
    tauriListens.push({ event: m[1], line: lineNumberAt(clean, m.index) });
  }

  if (rawContent.includes("@tauri-apps/api/event")) {
    const emitRe = /\b(?:emit|emitTo)\s*\(\s*(?:[^,]+,\s*)?["'`]([A-Za-z0-9_.:-]+)["'`]/g;
    for (const m of clean.matchAll(emitRe)) {
      tauriEmits.push({ event: m[1], line: lineNumberAt(clean, m.index) });
    }
  }

  return { tauriInvokes, tauriListens, tauriEmits };
}

function extractBalancedParens(text, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") {
      depth--;
      if (depth === 0) return text.slice(openIdx + 1, i);
    }
  }
  return null;
}

export function extractRustTauri(clean) {
  const tauriCommands = [];
  const registeredHandlers = [];
  const tauriEmits = [];
  const tauriListens = [];
  const eventConsts = new Map();

  const constStrRe = /\bconst\s+(EVENT_[A-Z0-9_]+|[A-Z0-9_]*EVENT[A-Z0-9_]*)\s*:\s*&str\s*=\s*"([^"]+)"/g;
  for (const m of clean.matchAll(constStrRe)) {
    eventConsts.set(m[1], m[2]);
  }

  const cmdAttrRe = /#\[tauri::command(?:\(([^)]*)\))?\]/g;
  for (const m of clean.matchAll(cmdAttrRe)) {
    const attrArgs = m[1] || "";
    const renameMatch = attrArgs.match(/rename_all\s*=\s*"([^"]+)"/);
    const renameAll = renameMatch ? renameMatch[1] : "camelCase";
    const startAfter = m.index + m[0].length;
    const after = clean.slice(startAfter, startAfter + 1200);
    const fnMatch = after.match(
      /^(?:\s*#\[[^\]]*\])*\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)\s*(?:<[^>]*>)?\s*\(/,
    );
    if (fnMatch) {
      const fnName = fnMatch[1];
      const openParenIdx = fnMatch.index + fnMatch[0].length - 1;
      const paramStr = extractBalancedParens(after, openParenIdx);
      if (paramStr !== null) {
        const line = lineNumberAt(clean, startAfter + fnMatch.index);
        tauriCommands.push({
          name: fnName,
          line,
          paramsEndLine: lineNumberAt(clean, startAfter + openParenIdx + paramStr.length + 1),
          renameAll,
          params: parseRustParams(paramStr, renameAll),
        });
      }
    }
  }

  const genRe = /tauri::generate_handler!\s*\[([\s\S]*?)\]/g;
  for (const m of clean.matchAll(genRe)) {
    for (const rawItem of m[1].split(",")) {
      const cleaned = rawItem.replace(/#\[[^\]]*\]/g, "").trim();
      if (!cleaned) continue;
      const segs = cleaned.split("::");
      const name = segs[segs.length - 1].trim();
      if (/^[A-Za-z0-9_]+$/.test(name)) registeredHandlers.push(name);
    }
  }

  const rustEmitRe =
    /\.\s*(?:emit|emit_to|emit_filter)\s*\(\s*(?:[^,]+,\s*)?(?:"([A-Za-z0-9_.:-]+)"|([A-Z][A-Z0-9_]+))/g;
  for (const m of clean.matchAll(rustEmitRe)) {
    if (m[1]) {
      tauriEmits.push({ event: m[1], line: lineNumberAt(clean, m.index) });
    } else if (m[2]) {
      tauriEmits.push({
        event: eventConsts.get(m[2]) || m[2],
        constName: m[2],
        line: lineNumberAt(clean, m.index),
      });
    }
  }

  const rustListenRe = /\.\s*listen(?:_any)?\s*\(\s*"([A-Za-z0-9_.:-]+)"/g;
  for (const m of clean.matchAll(rustListenRe)) {
    tauriListens.push({ event: m[1], line: lineNumberAt(clean, m.index) });
  }

  return { tauriCommands, registeredHandlers, tauriEmits, tauriListens, eventConsts };
}

export function analyzeTauriBridges({
  parsed,
  changedSet,
  diffInfoByFile,
  rangesOverlap,
  addEdge,
}) {
  const rustCommandMap = new Map();
  const registeredHandlerSet = new Set();
  const tsInvokeMap = new Map();
  const eventPublishers = new Map();
  const eventSubscribers = new Map();

  // Resolve cross-file Rust event constants
  const globalEventConsts = new Map();
  for (const info of parsed.values()) {
    if (info.eventConsts) {
      for (const [k, v] of info.eventConsts.entries()) globalEventConsts.set(k, v);
    }
  }
  for (const info of parsed.values()) {
    if (info.lang === "rust" && info.tauriEmits) {
      for (const ev of info.tauriEmits) {
        if (ev.constName && globalEventConsts.has(ev.constName)) {
          ev.event = globalEventConsts.get(ev.constName);
        }
      }
    }
  }

  for (const [rel, info] of parsed.entries()) {
    if (info.lang === "rust") {
      for (const cmd of info.tauriCommands || []) {
        if (!rustCommandMap.has(cmd.name)) rustCommandMap.set(cmd.name, []);
        rustCommandMap.get(cmd.name).push({ file: rel, ...cmd });
      }
      for (const h of info.registeredHandlers || []) registeredHandlerSet.add(h);
      for (const ev of info.tauriEmits || []) {
        if (!eventPublishers.has(ev.event)) eventPublishers.set(ev.event, []);
        eventPublishers.get(ev.event).push({ file: rel, line: ev.line, lang: "rust" });
      }
      for (const ev of info.tauriListens || []) {
        if (!eventSubscribers.has(ev.event)) eventSubscribers.set(ev.event, []);
        eventSubscribers.get(ev.event).push({ file: rel, line: ev.line, lang: "rust" });
      }
    } else if (info.lang === "ts") {
      for (const inv of info.tauriInvokes || []) {
        if (!tsInvokeMap.has(inv.command)) tsInvokeMap.set(inv.command, []);
        tsInvokeMap.get(inv.command).push({ file: rel, ...inv });
      }
      for (const ev of info.tauriEmits || []) {
        if (!eventPublishers.has(ev.event)) eventPublishers.set(ev.event, []);
        eventPublishers.get(ev.event).push({ file: rel, line: ev.line, lang: "ts" });
      }
      for (const ev of info.tauriListens || []) {
        if (!eventSubscribers.has(ev.event)) eventSubscribers.set(ev.event, []);
        eventSubscribers.get(ev.event).push({ file: rel, line: ev.line, lang: "ts" });
      }
    }
  }

  const lineTouchedNear = (relPath, line, pad = 2) => {
    const d = diffInfoByFile.get(relPath);
    if (!d || d.added_lines.length === 0) return false;
    return rangesOverlap(Math.max(1, line - pad), line + pad, d.added_lines);
  };

  const ipcBridges = [];
  for (const [cmdName, invokes] of tsInvokeMap.entries()) {
    const defs = rustCommandMap.get(cmdName) || [];
    for (const inv of invokes) {
      for (const def of defs) {
        addEdge(inv.file, def.file);
        const defInfo = parsed.get(def.file);
        const defSym = defInfo?.symbols.find((s) => (s.shortName || s.name) === cmdName);
        const defDiff = diffInfoByFile.get(def.file);
        const defTouched =
          changedSet.has(def.file) &&
          defDiff &&
          (defSym
            ? rangesOverlap(def.line, defSym.endLine, defDiff.added_lines)
            : lineTouchedNear(def.file, def.line, 15));
        const invTouched = changedSet.has(inv.file) && lineTouchedNear(inv.file, inv.line, 3);
        if (defTouched || invTouched) {
          ipcBridges.push({
            type: "tauri_command",
            name: cmdName,
            from_file: inv.file,
            from_line: inv.line,
            to_file: def.file,
            to_line: def.line,
            registered: registeredHandlerSet.has(cmdName),
          });
        }
      }
    }
  }

  for (const [eventName, pubs] of eventPublishers.entries()) {
    const subs = eventSubscribers.get(eventName) || [];
    for (const p of pubs) {
      for (const s of subs) {
        const pubTouched = changedSet.has(p.file) && lineTouchedNear(p.file, p.line, 3);
        const subTouched = changedSet.has(s.file) && lineTouchedNear(s.file, s.line, 3);
        if (pubTouched || subTouched) {
          ipcBridges.push({
            type: "tauri_event",
            name: eventName,
            from_file: p.file,
            from_line: p.line,
            to_file: s.file,
            to_line: s.line,
          });
        }
      }
    }
  }

  const staticAlerts = [];
  for (const [rel, info] of parsed) {
    if (info.lang === "rust") {
      for (const cmd of info.tauriCommands || []) {
        if (!lineTouchedNear(rel, cmd.line, 12)) continue;
        if (!registeredHandlerSet.has(cmd.name)) {
          staticAlerts.push({
            severity: "high",
            code: "UNREGISTERED_TAURI_COMMAND",
            file: rel,
            line: cmd.line,
            message: `\`#[tauri::command] fn ${cmd.name}\` is not registered in \`tauri::generate_handler![...]\`.`,
          });
        }
      }
    } else if (info.lang === "ts") {
      for (const inv of info.tauriInvokes || []) {
        const rustDefs = rustCommandMap.get(inv.command) || [];
        const invTouched = lineTouchedNear(rel, inv.line, 4);
        // A backend-only parameter change can break a caller outside the diff.
        const defTouched = rustDefs.some((d) =>
          rangesOverlap(d.line, d.paramsEndLine, diffInfoByFile.get(d.file)?.added_lines || []),
        );
        if (!invTouched && !defTouched) continue;
        if (rustDefs.length === 0 && !registeredHandlerSet.has(inv.command)) {
          staticAlerts.push({
            severity: "high",
            code: "ORPHAN_TAURI_INVOKE",
            file: rel,
            line: inv.line,
            message: `Frontend calls \`invoke("${inv.command}")\` with no matching \`#[tauri::command]\` or \`generate_handler![]\` entry.`,
          });
        } else if (rustDefs.length === 1 && inv.argKeys && !inv.hasSpread) {
          const def = rustDefs[0];
          const expectedJs = new Set(def.params.map((p) => p.jsName));
          const unknownKeys = inv.argKeys.filter((k) => !expectedJs.has(k));
          const provided = new Set(inv.argKeys);
          const missingRequired = def.params
            .filter((p) => !p.optional && !provided.has(p.jsName))
            .map((p) => p.jsName);
          if (unknownKeys.length > 0 || missingRequired.length > 0) {
            const parts = [];
            if (unknownKeys.length > 0) parts.push(`unknown keys: [${unknownKeys.join(", ")}]`);
            if (missingRequired.length > 0) parts.push(`missing required keys: [${missingRequired.join(", ")}]`);
            staticAlerts.push({
              severity: "high",
              code: "TAURI_IPC_ARG_MISMATCH",
              file: rel,
              line: inv.line,
              message: `\`invoke("${inv.command}")\` argument mismatch against \`${def.file}:${def.line}\` (rename_all=${def.renameAll}): ${parts.join("; ")}.`,
            });
          }
        }
      }
    }
  }

  const uniqueIpc = [];
  const ipcSeen = new Set();
  for (const b of ipcBridges) {
    const k = `${b.type}:${b.name}:${b.from_file}:${b.to_file}`;
    if (!ipcSeen.has(k)) {
      ipcSeen.add(k);
      uniqueIpc.push(b);
    }
  }

  return { ipcBridges: uniqueIpc, staticAlerts, tsInvokeMap };
}
