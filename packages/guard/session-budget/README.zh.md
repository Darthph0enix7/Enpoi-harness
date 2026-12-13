---
description: "面向单会话与子代理树的 token、工具调用和墙钟硬预算，仅拒绝式执行并记录结构化的 budget 终止原因。"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-budget

[English](README.md) | 中文

## 概述

当宿主需要限制无人值守工作时使用本包。`ctx.sessionBudgets.attach(session, limits)` 统计挂载会话及其（默认）子代理树的累计 token（输入、输出、缓存读取、缓存写入）、已提交工具调用与墙钟时间。达到任一上限即取消正在运行的工作，并在 `read()` 中记录结构化的 `budget` 终止。执行是仅拒绝式的：服务从不放宽上限，也不放行调用。

服务默认不挂载。工作插件根据自己的设置挂载预算；此包不硬编码任何上限。

## 目录

- [使用本包](#use-this-package)
- [实现说明](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发说明](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

```ts
const handle = ctx.sessionBudgets.attach(session, { tokens: 400_000, wallMs: 1_800_000, toolCalls: 500 })
ctx.effect(() => () => handle.dispose())
```

`attach` 返回调用方持有的句柄：`update(partial)` 合并上限，`read()`/`report()` 返回脱离的用量报告，`dispose()` 停止执行。`tree: false` 只约束挂载会话。`terminalReason` 设置代理记录中的 hook 取消原因。

### 何时选择它

适用于无头任务、由 hub 驱动的工作进程，或任何支出必须可预测的会话。它取代每个插件各写一套 token 监视器。

### 何时不要使用

不要把它当作交互用户的权限或配额系统；它停止工作，不拒绝单个工具调用。token 计数可能因一次在途模型调用而略微超出。

-----

<a id="understand-the-implementation"></a>
## 实现说明

- 挂载 `sessionQuery` 时 token 来自持久 `tokenUsage` 投影，四个桶求和；无该服务时回退到 Assistant 结算用量事件。
- 工具调用统计已提交的 `tool/call` 事件。
- 墙钟从挂载时开始。
- 触发时以 `{ kind: 'hook', reason }` 取消每个正在运行的成员代理，并发出带精确报告的 `session-budget/reached`。
- 墙钟通道使用由 `wallCheckIntervalMs` 配置的单个 unref 定时器。

-----

<a id="further-exploration"></a>
## 延伸阅读

- [会话子系统](../../docs/subsystems/session.md) — 持久事件与投影。
- [工作进程 harness 接缝](../../../dsh-migration/94-worker-harness-seams.md) — 本服务所属的通道契约。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

不报告成本：harness 没有计费数据。在途模型调用可能在其用量提交前越过 token 上限；下一个可观察检查点会停止该回合。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

该服务是守卫，而非循环改动。调用方持有句柄并必须在卸载时释放；服务在释放时移除成员关系，后续会话事件不会复活已失效的预算。

</details>
