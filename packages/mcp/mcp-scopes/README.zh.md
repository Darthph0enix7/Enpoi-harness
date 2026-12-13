---
description: "仅在匹配会话存活期间挂载的 MCP 服务器作用域，以及从实时会话元数据与凭据引用解析的逐调用 HTTP 头。"
kind: "package-reference"
---

# @deepseek-ai/dsh-mcp-scopes

[English](README.md) | 中文

## 概述

工作插件可以只在匹配其作用域的会话存活期间挂载 MCP 服务器，并依据该会话的元数据（`jobId`、`fence`、标签、预设）为每次出站调用附加请求头。请求头值引用凭据，而不是存放密钥，因此插件配置、工具 schema、会话日志与错误文本都不会出现敏感信息。

`ctx.mcpScopes` 提供 `ctx.mcpHeaderProvider`，即传输层已有的逐请求头接缝。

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
ctx.effect(() => ctx.mcpScopes.mountScoped({
  id: 'jarvis-hub',
  name: 'jarvis-hub',
  entry: { transport: 'streamable-http', url: 'http://127.0.0.1:7700/mcp' },
  match: session => session.workspace === jarvisWorkspaceId,
  headers: session => ({ 'x-job-id': sessionIdJob(session), authorization: { credential: 'cred:jarvis-hub' } }),
}))
```

`registerHeaders` 只贡献请求头，不拥有挂载。两者都返回释放器。

### 何时选择它

适用于凭据与任务身份逐调用变化的工作进程，或 MCP 服务器只应在其会话存活期间存在的情况。

### 何时不要使用

不要用于静态凭据；在管理器条目的 `headers` 中使用 `${credential:…}` 模板。挂载期间工具对所有存活代理可见，因此不要指望作用域对其他会话隐藏工具。

-----

<a id="understand-the-implementation"></a>
## 实现说明

- 单一服务提供 `mcpHeaderProvider`；Streamable HTTP 传输会为每个请求（含 SSE 与 DELETE）调用它。
- 凭据引用逐调用经 `ctx.credentials` 解析；缺失的引用会丢弃该请求头。
- `mountScoped` 在至少一个匹配会话存在时通过 `ctx.mcpManager.register` 挂载，并在无匹配时卸载。
- 作用域视图包含 id、cwd、工作区 id、预设、标签与来源。

-----

<a id="further-exploration"></a>
## 延伸阅读

- [MCP 组](../README.zh.md) — 本接缝接入的管理器与客户端。
- [工作进程 harness 接缝](../../../dsh-migration/94-worker-harness-seams.md) — 本通道契约。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

已挂载服务器的工具对所有存活代理可见，而不只对匹配会话。需要隔离时按角色隐藏工具，或为每个作用域使用独立服务器名。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

传输层已逐请求解析 `ctx.mcpHeaderProvider`；本包只聚合提供者，从不存储解析后的值。

</details>
