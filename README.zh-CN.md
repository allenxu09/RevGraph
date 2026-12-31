# <img src="./assets/logo.svg" alt="" width="32" height="32" /> RevGraph

[English](./README.md) · [npm](https://www.npmjs.com/package/revgraph) · [MIT](./LICENSE)

改了函数签名，哪些调用方还在用旧参数？RevGraph 帮代码评审 Agent 找到 **diff 之外也要看的文件**。CLI 整理依赖和调用位置，[评审 Skill](./skills/revgraph/SKILL.md) 引导 Agent 沿着调用链核对实际行为。

![计价函数 total 新增 tax 参数，结账页已经传入税额，收据页还在调用 total(net)。](./assets/showcase.svg)

这个[测试用例](./test/revgraph.test.mjs)只改了 `pricing.ts` 和 `checkout.ts`。RevGraph 会指出没改动的 `receipt.ts:3`，评审者可以直接去看那里漏传的参数。

## 快速开始

需要 Node.js 20+ 和 Git。评审 GitHub PR 时还需要用 `gh` 登录。无需构建、安装运行时依赖或配置额外的模型密钥。

```sh
npx skills add allenxu09/RevGraph
```

装好后可以直接对 Agent 说「用 RevGraph 评审 PR #123」或「看看本地改动有没有漏掉调用方」。

单独使用 CLI 时，`npx revgraph pack` 运行 npm 已发布版。要用仓库里的最新功能，可以在本仓库运行以下命令。

```sh
node skills/revgraph/scripts/cli.mjs pack --repo /path/to/project
```

## 评审时能看到什么

1. **改动范围**。分列代码、测试、文档、CI 和其他文件的改动量。评审 PR 时还会显示 CI 结果、合并冲突、能查到的关联 Issue 状态，以及可能重叠的开放 PR 或草稿。
2. **影响范围**。依赖图标出签名变化和两跳内的调用位置，还会列出最多 8 个共享依赖的未改动入口。建议先看接口约定和实现，再看调用方。
3. **判断依据**。Agent 先在基线版本上核实问题，再追溯原设计保护了什么，用实际可能出现的输入比较前后行为。报告会分开写新增回归、待补证据、已有问题，以及需要维护者决定的取舍。

轻量解析器支持 TypeScript、JavaScript、Python、Go 和 Rust。在 Tauri 项目中，还能串起 TypeScript 和 Rust 之间的命令与事件。静态检查会提示已删除文件的残留引用、IPC 参数不匹配和项目自定义规则命中。动态加载和间接调用可能漏检。

## 命令行

用 `npm install -g revgraph` 安装后，在目标仓库运行。

```sh
revgraph pack                             # 已暂存、未暂存和未跟踪的改动
revgraph pack --pr 123                    # 也可以传 GitHub PR 链接
revgraph pack --from main --to HEAD
revgraph pack -c <sha>
revgraph pack -b "结账时计入税额" --format json --output /tmp/review.json

revgraph preview --from main              # 只看改动范围
revgraph graph --pr 123                   # 依赖图和静态提示
revgraph rules src/pricing.ts             # 文件匹配的规则
```

PR 模式只拉取 Git 对象，不切换分支。目标版本或 GitHub 信息不可用时，请留意输出中的警告。

## 项目规则

把贡献流程和合入要求写进 `.revgraph/policy.md`。RevGraph 依次查找 `--policy <path>`、项目配置和 `~/.revgraph/policy.md`，使用第一个找到的文件。

在 `.revgraph/rules.json` 中添加项目检查项。下面的例子会在数据库版本发生变化时，提醒评审者检查升级后能否保留已有数据。

```json
{
  "version": 1,
  "static_alerts": [
    {
      "id": "SCHEMA_VERSION_GUARD",
      "severity": "high",
      "patterns": ["src/db/**"],
      "diff_regex": "\\bSCHEMA_VERSION\\b",
      "message": "检查升级后能否保留已有数据。"
    }
  ],
  "rules": [
    {
      "id": "billing",
      "patterns": ["src/billing/**"],
      "checklist": ["请求失败后重试会不会重复扣款？"]
    }
  ]
}
```

规则按[内置默认值](./skills/revgraph/references/rules.json)、`~/.revgraph/rules.json`、项目配置、`--rule <path>` 的顺序合并。同名 ID 以后者为准。`"extends": false` 会丢弃之前的规则，单条规则的 `"override": true` 只替换匹配文件的内置规则。

## 示例与评测

- [cc-switch 项目配置](./examples/cc-switch.rules.json)涵盖 Tauri IPC、数据库迁移和共享配置文件。
- [v0.2.1 的评测](./docs/benchmark.md)选取了 cc-switch 的 10 次已合并改动。两组都找到了 4 个已确认的跨文件缺陷，使用 RevGraph 的平均评审耗时为 188 秒，对照组为 232 秒。

在本仓库运行 `npm test` 可以测试 CLI。评审流程参考了 [alibaba/open-code-review](https://github.com/alibaba/open-code-review)。
