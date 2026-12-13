---
description: "可由插件注册的宿主状态提供者，聚合到 hostStatus Remote 以及 dsh doctor 打印的快照。"
kind: "package-reference"
---

# @deepseek-ai/dsh-host-status

[English](README.md) | 中文

## 摘要

工作插件需要在不教会宿主认识自身的情况下暴露健康状态。`ctx.hostStatus.register({ id, label, source, status })` 在调用方生命周期内贡献一行。服务把所有行聚合到 `hostStatus.list` Remote，隔离抛错或缓慢的提供者，并写入 `$DSH_HOME/status/host-status.json`；`dsh doctor` 在 `Plugin status` 段打印这些行。

服务默认不挂载。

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
ctx.effect(() => ctx.hostStatus.register({
  id: 'worker',
  label: 'Worker',
  source: 'plugin:example',
  status: async () => ({ queued: 0, running: 1, lastError: null }),
}))
```

### 何时选择它

适用于拥有后台工作、网络链路或持久队列，且运维者需要把这些健康状态与宿主检查并列查看的插件。

### 何时不要使用

不要用于逐请求遥测或含密诊断；状态行会写入普通文件。

-----

<a id="understand-the-implementation"></a>
## 实现说明

- 每次提供者读取受 `providerTimeoutMs` 限制（默认 5000）。
- 失败只为该行产生 `{ state: 'error', error }`。
- 每次注册变化和每个 `refreshIntervalMs`（默认 30000，0 禁用）重写快照。
- 快照写入是尽力而为；不可写的 home 不会让 `list()` 失败。

-----

<a id="further-exploration"></a>
## 延伸阅读

- [Host 组](../README.zh.md) — 其他宿主服务。
- [工作进程 harness 接缝](../../../dsh-migration/94-worker-harness-seams.md) — 本通道契约。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

快照不是带认证的端点；它继承 DSH home 的权限。远程消费者应读取 `hostStatus.list` Remote。

<a id="dev-note"></a>
## 开发说明

<details>
<summary>维护者工作上下文 — 点击展开</summary>

`DSH_HOST_STATUS_FILE` 为测试和受管安装覆盖快照路径。`dsh doctor` 读取同一路径而无需启动宿主。

</details>
