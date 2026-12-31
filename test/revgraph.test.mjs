import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { extractLinkedIssues, findOverlappingOpenPrs, summarizeCiChecks } from "../skills/revgraph/scripts/git.mjs";
import { buildDependencyGraph } from "../skills/revgraph/scripts/graph.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../skills/revgraph/scripts/cli.mjs");

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "revgraph-test-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@revgraph.dev"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

function writeRepoFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
}

function gitCommitAll(root, msg) {
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", msg], { cwd: root });
}

function runCli(args, cwd) {
  return execFileSync("node", [CLI_PATH, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

test("TypeScript monorepo: aliases, signature change, caller impact, topo order & BROKEN_IMPORT", (t) => {
  const repo = makeTempRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  writeRepoFiles(repo, {
    "apps/web/tsconfig.json": JSON.stringify({
      compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } },
    }),
    "apps/web/src/core.ts": `export function computeTotal(price: number): number {\n  return price;\n}\n`,
    "apps/web/src/legacy.ts": `export const LEGACY_FLAG = true;\n`,
    "apps/web/src/service.ts": `import { computeTotal } from "@/core";\nimport { LEGACY_FLAG } from "./legacy";\nexport function checkout(p: number) {\n  return LEGACY_FLAG ? computeTotal(p) : 0;\n}\n`,
    "apps/web/src/service.test.ts": `import { checkout } from "./service";\nconsole.log(checkout(10));\n`,
  });
  gitCommitAll(repo, "init");

  // Modify signature in core.ts, update test, and delete legacy.ts while service.ts still imports it
  writeRepoFiles(repo, {
    "apps/web/src/core.ts": `export function computeTotal(price: number, tax: number): number {\n  return price + tax;\n}\n`,
    "apps/web/src/service.test.ts": `import { checkout } from "./service";\nconsole.log(checkout(20));\n`,
  });
  fs.unlinkSync(path.join(repo, "apps/web/src/legacy.ts"));

  const out = runCli(["pack", "--format", "json"], repo);
  const pack = JSON.parse(out);

  assert.equal(pack.schema_version, 1);
  assert.equal(pack.mode, "workspace");
  assert.equal(pack.graph.stats.tauri_detected, false);

  // BROKEN_IMPORT static alert for deleted legacy.ts still imported by service.ts
  const broken = pack.graph.static_alerts.find((a) => a.code === "BROKEN_IMPORT");
  assert.ok(broken, "expected BROKEN_IMPORT alert");
  assert.equal(broken.file, "apps/web/src/legacy.ts");
  assert.match(broken.message, /apps\/web\/src\/service\.ts/);

  // Changed symbol computeTotal detected with signature_changed and caller in service.ts
  const coreFile = pack.graph.files.find((f) => f.path === "apps/web/src/core.ts");
  assert.ok(coreFile);
  assert.ok(coreFile.upstream_1hop.includes("apps/web/src/service.ts"));
  const sym = coreFile.changed_symbols.find((s) => s.name === "computeTotal");
  assert.ok(sym);
  assert.equal(sym.signature_changed, true);
  assert.ok(sym.callers.some((c) => c.file === "apps/web/src/service.ts"));

  // Review order puts core.ts before service.test.ts
  const orderPaths = pack.graph.review_order.map((r) => r.path);
  assert.ok(orderPaths.indexOf("apps/web/src/core.ts") < orderPaths.indexOf("apps/web/src/service.test.ts"));
});

test("A changed price calculation leaves an untouched receipt caller in the reviewed commit", (t) => {
  const repo = makeTempRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const caller = (name, args) => [
    'import { total } from "~/pricing";',
    `export function ${name}(net: number, tax: number) {`,
    `  return total(${args});`,
    "}\n",
  ].join("\n");
  writeRepoFiles(repo, {
    "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "~/*": ["src/*"] } } }),
    "src/pricing.ts": "export function total(net: number) { return net; }\nexport const currency = 'EUR';\n",
    "src/checkout.ts": caller("checkout", "net"),
    "src/receipt.ts": caller("receipt", "net"),
    "src/pricing.test.ts": caller("testTotal", "net"),
    "src/label.ts": 'import { currency } from "~/pricing";\nconsole.log(currency);\n',
  });
  gitCommitAll(repo, "base");
  writeRepoFiles(repo, {
    "src/pricing.ts": "export function total(net: number, tax: number) { return net + tax; }\nexport const currency = 'EUR';\n",
    "src/checkout.ts": caller("checkout", "net, tax"),
  });
  gitCommitAll(repo, "include tax at checkout");

  // Neither local edits nor a newer alias config should hide the unchanged caller.
  writeRepoFiles(repo, { "tsconfig.json": "{}", "src/receipt.ts": "// local edits\n" });
  const pack = JSON.parse(runCli(["pack", "-c", "HEAD", "-f", "json"], repo));
  assert.deepEqual(pack.diff_composition, { code: { files: 2, insertions: 2, deletions: 2 } });
  assert.deepEqual(pack.graph.parallel_consumers, [{
    file: "src/receipt.ts", shared_deps: ["src/pricing.ts"], related_changed_files: ["src/checkout.ts"],
  }]);
  const pricing = pack.graph.files.find((f) => f.path === "src/pricing.ts");
  const total = pricing.changed_symbols.find((s) => s.name === "total");
  assert.ok(total.signature_changed);
  assert.ok(total.callers.some((c) => c.file === "src/receipt.ts" && c.line === 3 && c.snippet === "return total(net);"));
  assert.match(runCli(["pack", "--from", "HEAD^"], repo), /receipt\.ts. shares .+pricing\.ts. with .+checkout\.ts/);
});

test("Python: package + relative imports, def/class symbols & callers", (t) => {
  const repo = makeTempRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  writeRepoFiles(repo, {
    "pkg/__init__.py": "",
    "pkg/math_utils.py": `def calculate_fee(amount):\n    return amount * 0.1\n`,
    "pkg/billing.py": `from .math_utils import calculate_fee\n\nclass Invoice:\n    def total(self, amount):\n        return amount + calculate_fee(amount)\n`,
  });
  gitCommitAll(repo, "init py");

  writeRepoFiles(repo, {
    "pkg/math_utils.py": `def calculate_fee(amount, rate=0.1):\n    return amount * rate\n`,
  });

  const pack = JSON.parse(runCli(["pack", "--format", "json"], repo));
  const f = pack.graph.files.find((x) => x.path === "pkg/math_utils.py");
  assert.ok(f);
  assert.deepEqual(f.upstream_1hop, ["pkg/billing.py"]);
  const sym = f.changed_symbols.find((s) => s.name === "calculate_fee");
  assert.ok(sym);
  assert.equal(sym.signature_changed, true);
  assert.ok(sym.callers.some((c) => c.file === "pkg/billing.py"));
});

test("Go: go.mod module resolution, exported symbols & same-package callers", (t) => {
  const repo = makeTempRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  writeRepoFiles(repo, {
    "go.mod": "module github.com/acme/demo\n\ngo 1.22\n",
    "internal/auth/token.go": `package auth\n\nfunc VerifyToken(raw string) bool {\n\treturn raw != ""\n}\n`,
    "internal/auth/helper.go": `package auth\n\nfunc Check(raw string) bool {\n\treturn VerifyToken(raw)\n}\n`,
    "cmd/server/main.go": `package main\n\nimport (\n\t"github.com/acme/demo/internal/auth"\n)\n\nfunc main() {\n\t_ = auth.VerifyToken("abc")\n}\n`,
  });
  gitCommitAll(repo, "init go");

  writeRepoFiles(repo, {
    "internal/auth/token.go": `package auth\n\nfunc VerifyToken(raw string, strict bool) bool {\n\treturn strict && raw != ""\n}\n`,
  });

  const pack = JSON.parse(runCli(["pack", "--format", "json"], repo));
  const f = pack.graph.files.find((x) => x.path === "internal/auth/token.go");
  assert.ok(f);
  assert.ok(f.upstream_1hop.includes("cmd/server/main.go"));
  const sym = f.changed_symbols.find((s) => s.name === "VerifyToken");
  assert.ok(sym);
  assert.equal(sym.signature_changed, true);
  assert.ok(sym.callers.some((c) => c.file === "cmd/server/main.go"));
  assert.ok(sym.callers.some((c) => c.file === "internal/auth/helper.go"));
});

test("Rust workspace & auto-detected Tauri IPC checks", (t) => {
  const repo = makeTempRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  writeRepoFiles(repo, {
    "src-tauri/tauri.conf.json": "{}",
    "src-tauri/src/lib.rs": `mod commands;\npub fn run() {\n    let _ = tauri::generate_handler![commands::greet];\n}\n`,
    "src-tauri/src/commands.rs": `#[tauri::command]\npub fn greet(user_name: String) -> String {\n    user_name\n}\n`,
    "src/api.ts": `import { invoke } from "@tauri-apps/api/core";\nexport function callGreet() {\n  return invoke("greet", { userName: "ada" });\n}\n`,
  });
  gitCommitAll(repo, "init tauri");

  writeRepoFiles(repo, {
    "src-tauri/src/commands.rs": '#[tauri::command]\npub fn greet(full_name: String) -> String {\n    full_name\n}\n',
  });
  const backendOnly = JSON.parse(runCli(["graph", "--format", "json"], repo));
  const mismatch = backendOnly.graph.static_alerts.find((a) => a.code === "TAURI_IPC_ARG_MISMATCH");
  assert.equal(mismatch.file, "src/api.ts");
  assert.match(mismatch.message, /missing required keys: \[fullName\]/);

  // Break arg casing + add unregistered command + orphan invoke
  writeRepoFiles(repo, {
    "src-tauri/src/commands.rs": `#[tauri::command]\npub fn greet(user_name: String) -> String {\n    format!("hi {}", user_name)\n}\n\n#[tauri::command]\npub fn secret_cmd() {}\n`,
    "src/api.ts": `import { invoke } from "@tauri-apps/api/core";\nexport function callGreet() {\n  return invoke("greet", { wrongKey: "ada" });\n}\nexport function callMissing() {\n  return invoke("does_not_exist");\n}\n`,
  });

  const pack = JSON.parse(runCli(["pack", "--format", "json"], repo));
  assert.equal(pack.graph.stats.tauri_detected, true);

  const codes = new Set(pack.graph.static_alerts.map((a) => a.code));
  assert.ok(codes.has("UNREGISTERED_TAURI_COMMAND"), "expected UNREGISTERED_TAURI_COMMAND");
  assert.ok(codes.has("ORPHAN_TAURI_INVOKE"), "expected ORPHAN_TAURI_INVOKE");
  assert.ok(codes.has("TAURI_IPC_ARG_MISMATCH"), "expected TAURI_IPC_ARG_MISMATCH");
  assert.ok(pack.graph.ipc_bridges.some((b) => b.type === "tauri_command" && b.name === "greet"));
});

test("Rules 4-tier merge, override, extends:false, declarative static_alerts & commit/range modes", (t) => {
  const repo = makeTempRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  writeRepoFiles(repo, {
    "src/db/schema.ts": `export const SCHEMA_VERSION = 1;\n`,
    ".revgraph/rules.json": JSON.stringify({
      version: 1,
      static_alerts: [
        {
          id: "SCHEMA_GUARD",
          severity: "critical",
          patterns: ["src/db/**"],
          diff_regex: "\\bSCHEMA_VERSION\\b",
          message: "Schema version modified.",
        },
      ],
      rules: [
        {
          id: "db-custom",
          name: "DB Custom",
          patterns: ["src/db/**"],
          checklist: ["Check migration idempotency."],
        },
      ],
    }),
  });
  gitCommitAll(repo, "base");

  writeRepoFiles(repo, {
    "src/db/schema.ts": `export const SCHEMA_VERSION = 2;\n`,
  });
  gitCommitAll(repo, "bump schema");

  // Default extends=true merges built-in ts-js rule + repo db-custom rule
  const pack = JSON.parse(runCli(["pack", "-c", "HEAD", "--format", "json"], repo));
  assert.equal(pack.mode, "commit");
  assert.ok(pack.graph.static_alerts.some((a) => a.code === "SCHEMA_GUARD"));
  const group = pack.rules.groups.find((g) => g.files.includes("src/db/schema.ts"));
  assert.ok(group);
  assert.ok(group.rule_names.includes("DB Custom"));
  assert.ok(group.rule_names.includes("TypeScript / JavaScript"));

  // Custom rule with extends: false drops built-in rules
  const customRulePath = path.join(repo, "only-custom.json");
  fs.writeFileSync(
    customRulePath,
    JSON.stringify({
      extends: false,
      rules: [{ id: "only", name: "Only", patterns: ["**/*.ts"], checklist: ["Only rule."] }],
    }),
  );
  const rulesOnly = JSON.parse(
    runCli(["rules", "--rule", customRulePath, "--format", "json", "src/db/schema.ts"], repo),
  );
  assert.deepEqual(rulesOnly.groups[0].rule_names, ["Only"]);

  // Markdown output + --output file
  const mdOut = path.join(repo, "out.md");
  runCli(["pack", "--from", "HEAD~1", "--to", "HEAD", "--output", mdOut], repo);
  const mdText = fs.readFileSync(mdOut, "utf8");
  assert.match(mdText, /# revgraph Review Context Pack/);
  assert.match(mdText, /SCHEMA_GUARD/);
});

test("Background file rejects oversized input instead of silently truncating", (t) => {
  const repo = makeTempRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  writeRepoFiles(repo, { "a.txt": "hello\n" });
  gitCommitAll(repo, "init");

  const bigBg = path.join(repo, "big.md");
  fs.writeFileSync(bigBg, "x".repeat(9000), "utf8");

  assert.throws(
    () => runCli(["preview", "-B", bigBg], repo),
    /exceeds 8000 character limit/,
  );
});

test("extractLinkedIssues strips HTML template comments and separates closing vs referenced", () => {
  const res = extractLinkedIssues({
    number: 500,
    url: "https://github.com/example/shop/pull/500",
    title: "feat(billing): support refund (#499)",
    body: `<!-- Fixes #123 -->\nFixes #420\nRelated to #421 and #500. See https://github.com/other/repo/issues/42`,
    closingIssuesReferences: [{ number: 422 }, { number: 42, url: "https://github.com/other/repo/issues/42" }],
  });
  assert.deepEqual(res.closing, [420, 422]);
  assert.deepEqual(res.referenced, [421, 499]);
});

test("GitHub checks distinguish missing data, pending jobs and failed status contexts", () => {
  assert.equal(summarizeCiChecks(null), null);
  assert.deepEqual(summarizeCiChecks([
    { name: "unit", status: "COMPLETED", conclusion: "SUCCESS" },
    { name: "build", status: "IN_PROGRESS", conclusion: "" },
    { context: "external", state: "ERROR" },
    { name: "docs", status: "COMPLETED", conclusion: "SKIPPED" },
    { name: "integration", status: "COMPLETED", conclusion: "TIMED_OUT" },
  ]), { total: 5, passed: 1, pending: ["build"], failed: ["external", "integration"], skipped: 1 });
});

test("PR triage flags a closed target issue but leaves historical references alone", (t) => {
  const repo = makeTempRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const graph = buildDependencyGraph({
    mode: "pr", repo_root: repo, reviewable_files: [], excluded_files: [],
    pr: {
      number: 12, state: "OPEN", base_ref: "main", mergeable: "CONFLICTING",
      ci_checks: summarizeCiChecks([{ context: "build", state: "FAILURE" }]),
      linked_issues: { closing: [10], referenced: [11] },
      linked_issue_details: [10, 11].map((number) => ({ number, state: "CLOSED" })),
    },
  });
  assert.deepEqual(graph.static_alerts.map((a) => [a.code, a.file]).sort(), [
    ["CI_CHECK_FAILED", "PR #12"],
    ["LINKED_ISSUE_CLOSED", "#10"],
    ["MERGE_CONFLICT", "PR #12"],
  ]);
});

test("findOverlappingOpenPrs matches narrow scopes and shared domain terms without noise", () => {
  const self = { number: 200, title: "feat(stripe): add webhook signature verification" };
  const openPrs = [
    { number: 200, title: "feat(stripe): add webhook signature verification", isDraft: false },
    { number: 150, title: "feat(stripe-billing): verify webhook signatures", isDraft: true },
    { number: 160, title: "feat(api): add webhook signature verification replay guard", isDraft: false },
    { number: 170, title: "fix(api): handle timeout retry", isDraft: false },
  ];
  const matches = findOverlappingOpenPrs(self, openPrs);
  assert.deepEqual(
    matches.map((m) => m.number),
    [150, 160],
  );
  assert.equal(matches[0].is_draft, true);
});

test("Governance policy (.revgraph/policy.md & --policy) and LARGE_PR alert", (t) => {
  const repo = makeTempRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  writeRepoFiles(repo, {
    ".revgraph/policy.md": "## Scope Policy\nAll billing changes require RFC approval.\n",
    "src/a.ts": "export const a = 1;\n",
  });
  gitCommitAll(repo, "init");

  // Create 20 new files to trigger LARGE_PR
  const manyFiles = {};
  for (let i = 0; i < 20; i++) {
    manyFiles[`src/mod_${i}.ts`] = `export const v${i} = ${i};\n`;
  }
  writeRepoFiles(repo, manyFiles);

  const packJson = JSON.parse(runCli(["pack", "--format", "json"], repo));
  assert.match(packJson.policy, /All billing changes require RFC approval/);
  assert.ok(packJson.graph.static_alerts.some((a) => a.code === "LARGE_PR"));

  const md = runCli(["pack"], repo);
  assert.match(md, /## 5\. Governance Policy & Matched Review Rules/);
  assert.match(md, /All billing changes require RFC approval/);
  assert.match(md, /LARGE_PR/);
});

test("Tauri parser handles #[allow(non_snake_case)] params and ignores untouched legacy invokes", (t) => {
  const repo = makeTempRepo();
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));

  writeRepoFiles(repo, {
    "src-tauri/tauri.conf.json": "{}",
    "src-tauri/src/lib.rs": `mod commands;\npub fn run() {\n    let _ = tauri::generate_handler![commands::pick_dir, commands::legacy_cmd];\n}\n`,
    "src-tauri/src/commands.rs": [
      `#[tauri::command]`,
      `pub fn pick_dir(#[allow(non_snake_case)] defaultPath: Option<String>, extra_flag: bool) {}`,
      ``,
      `#[tauri::command]`,
      `pub fn legacy_cmd(old_arg: String) {}`,
    ].join("\n"),
    "src/api.ts": [
      `import { invoke } from "@tauri-apps/api/core";`,
      `export function pickDir(defaultPath?: string) {`,
      `  return invoke("pick_dir", { defaultPath, extraFlag: true });`,
      `}`,
      ``,
      `// Legacy lines far from any touched line`,
      `export function untouched1() { return 1; }`,
      `export function untouched2() { return 2; }`,
      `export function untouched3() { return 3; }`,
      `export function untouched4() { return 4; }`,
      `export function untouched5() { return 5; }`,
      `export function untouched6() { return 6; }`,
      `export function legacyCaller() {`,
      `  return invoke("legacy_cmd", { wrongLegacyKey: "x" });`,
      `}`,
    ].join("\n"),
  });
  gitCommitAll(repo, "init tauri edge cases");

  // Touch only pickDir (line 2) while leaving legacyCaller (line 14) untouched
  writeRepoFiles(repo, {
    "src/api.ts": [
      `import { invoke } from "@tauri-apps/api/core";`,
      `export function pickDir(defaultPath?: string, flag = true) {`,
      `  return invoke("pick_dir", { defaultPath, extraFlag: flag });`,
      `}`,
      ``,
      `// Legacy lines far from any touched line`,
      `export function untouched1() { return 1; }`,
      `export function untouched2() { return 2; }`,
      `export function untouched3() { return 3; }`,
      `export function untouched4() { return 4; }`,
      `export function untouched5() { return 5; }`,
      `export function untouched6() { return 6; }`,
      `export function legacyCaller() {`,
      `  return invoke("legacy_cmd", { wrongLegacyKey: "x" });`,
      `}`,
    ].join("\n"),
  });

  const pack = JSON.parse(runCli(["pack", "--format", "json"], repo));
  const ipcAlerts = pack.graph.static_alerts.filter((a) => a.code === "TAURI_IPC_ARG_MISMATCH");
  assert.deepEqual(ipcAlerts, [], "expected no false-positive or untouched TAURI_IPC_ARG_MISMATCH");
});
