<div align="center">
  <img src="./assets/logo.svg" alt="RevGraph Logo" width="112" height="112" />
  <h1>RevGraph</h1>
  <p><strong>零构建、带依赖影响图的轻量代码评审 CLI 与 Agent Skill。</strong></p>

  <p>
    <a href="https://www.npmjs.com/package/revgraph"><img src="https://img.shields.io/npm/v/revgraph?color=cb3837&label=npm" alt="npm version" /></a>
    <a href="https://github.com/allenxu09/RevGraph/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white" alt="Node.js >= 20" /></a>
    <a href="https://github.com/allenxu09/RevGraph"><img src="https://img.shields.io/badge/dependencies-0-brightgreen" alt="Zero Dependencies" /></a>
    <a href="https://github.com/allenxu09/RevGraph/stargazers"><img src="https://img.shields.io/github/stars/allenxu09/RevGraph?style=flat" alt="GitHub Stars" /></a>
  </p>

  <p>
    <a href="./README.md">English</a> · <strong>中文文档</strong>
  </p>

  <p>
    <img src="./assets/showcase.png" alt="RevGraph 在 farion1231/cc-switch 提交 dbc7eb713 上的真实输出" width="100%" />
  </p>
  <p>
    <sub>真实输出示例：在 <a href="https://github.com/farion1231/cc-switch"><code>farion1231/cc-switch</code></a> 上运行 <code>revgraph pack -c dbc7eb713</code>（3.4 秒索引 1,257 个源码文件，0 依赖，0 LLM Token）。</sub>
  </p>
</div>

---

受 [alibaba/open-code-review](https://github.com/alibaba/open-code-review) Delegation Mode 启发，`revgraph` 在宿主 Coding Agent（Claude Code、Codex、Cursor、Antigravity 等）开始读 Diff 之前，先用确定性脚本生成**模块依赖图、变更符号调用链、静态告警、自底向上评审顺序与分组规则**——**零第三方依赖、零编译步骤、无需额外配置 LLM API Key**。

## 核心能力

- **四语言依赖图 + 自动 Monorepo 发现**：基于 `git ls-files` 自动遵守 `.gitignore`，内置零依赖轻量解析器覆盖 **TypeScript / JavaScript、Python、Go、Rust**；检测到 `src-tauri/` 时自动启用 **Tauri IPC / Event 跨语言桥接检测**（非 Tauri 仓库零开销零噪音）。
- **变更符号与 1–2 跳调用方追踪**：自动标记 `[SIGNATURE CHANGED]`，列出跨文件调用点（`file:line`）与爆炸半径（Blast Radius）。
- **自动自底向上 Review 顺序**：按依赖图拓扑顺序先审契约/底层被依赖模块，再审消费方，测试与文档垫底。
- **Pre-LLM 确定性静态告警**：内置删文件断链检测（`BROKEN_IMPORT`）、开放中重复 PR 探测（`POTENTIAL_OVERLAPPING_PR`）、大 PR 提示（`LARGE_PR`）、`rules.json` 声明式守卫（`diff_regex` / `import_regex`）及可选 Tauri IPC 校验。
- **Pre-Review 治理分诊与前提校验门控**：支持可选 `.revgraph/policy.md`（`--policy`），通过 4 路 Verdict（`LGTM` / `Request Changes` / `Hold` / `Redirect`）与 Fast-Exit 将代码质量与合入策略解耦；引入 `Needs Author Verification`，避免未验证的高风险外部假设被 `<80` 过滤静默吞掉。
- **4 种评审目标**：本地工作区（staged + unstaged + untracked）、GitHub PR（`--pr <编号|URL>`，只读拉取不碰工作区，自动提取关联 Issue 与重叠 PR）、分支对比（`--from..--to`）、单提交（`-c <sha>`）。
- **4 级可组合规则**：内置 TS/JS、Python、Go、Rust、SQL 迁移、CI/Shell 高信噪比默认规则，项目通过 `.revgraph/rules.json` 默认追加合并。

## 10 个真实 PR 对照评测（`farion1231/cc-switch`）

使用同一 `flash` 模型对 [`farion1231/cc-switch`](https://github.com/farion1231/cc-switch) 的 **10 个已合并真实提交**（**167 个改动文件**，`+7,515 / -709` 行）进行严格双盲对照评测（[完整数据与逐 PR 明细](./docs/benchmark.md)）：

| 指标 | 裸 Agent Review | 挂载 RevGraph Review | 效果对比 |
|---|---:|---:|---|
| **0-Token 确定性前置拦截** | `0` | **19 条 IPC · 176 处签名变更 · 242 调用点 · 5 告警** | **均耗时 2.9s**（0 LLM Token，0 误报） |
| **有效信号率（反噪音）** | 19 条评论（4 真 Bug + 15 Nit = **21%**) | 5 条评论（3 真 Bug + 2 Nit = **60%**，0 误报） | **评论噪音降低 73.7%** |
| **跨文件高信号 Bug 召回** | **4 / 4** (`100%`) | **3 / 4** (`75%`) | 命中全部 3 个 Rust/安全/缓存 Bug；漏 1 个 TS 可选字段契约 Bug |
| **单 PR 评审耗时与工具调用** | 231.7s · 31.2 次 | **189.4s** · 41.5 次 | **评审提速 18.3%**（**9/10 PR 更快**）；多出调用用于逐个核查图列出的调用方 |

## 谁在使用

- **[cc-switch](https://github.com/farion1231/cc-switch)** — `cc-switch` 团队已将其用于日常 Tauri + Rust + TypeScript PR 评审（完整规则与声明式守卫示例见 [examples/cc-switch.rules.json](./examples/cc-switch.rules.json)）。

## 快速开始

### 作为 Agent Skill 安装（推荐）

```bash
npx skills add allenxu09/RevGraph
```

`skills/revgraph/` 完全自包含，安装后无需再单独装全局 CLI，直接对你的 Agent 说：
- *“用 revgraph review 我当前的本地改动”*
- *“用 revgraph 评审 PR #123”*

### 作为独立 CLI 使用

```bash
npm install -g revgraph
# 或免安装直接运行：
npx revgraph pack

# 一键生成完整评审上下文包（Preview + 依赖图 + 静态告警 + 分组规则）
revgraph pack
revgraph pack --pr 123
revgraph pack --from main --to HEAD
revgraph pack -c <sha>
revgraph pack -b "重构鉴权刷新逻辑" --format json --output /tmp/pack.json

# 单阶段子命令
revgraph preview
revgraph graph
revgraph rules
```

## 自定义规则

规则按以下 4 级合并（优先级从高到低）：
1. `--rule <path>`
2. `<repo>/.revgraph/rules.json`
3. `~/.revgraph/rules.json`
4. 内置 `references/rules.json`

项目/用户配置默认**扩展合并**内置规则；设置 `"extends": false` 可关闭下层默认规则，或在单条规则上设 `"override": true` 替换内置规则。完整项目示例见 [examples/cc-switch.rules.json](./examples/cc-switch.rules.json)。

## 运行测试

```bash
npm test
```

需要 Node.js `>= 20` 与 Git（`--pr` 模式需 `gh` CLI）。协议：MIT。
