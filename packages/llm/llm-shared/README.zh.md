---
description: "已验证所有者设备与 USB 棒之间的共享模型：所有者代理、棒端提供者与模型流协议。"
kind: "package-reference"
---

# @deepseek-ai/dsh-llm-shared

[English](README.md) | 中文

## Summary

通过加密中继链路，将已验证所有者设备上的指定模型共享给 USB 棒。所有者代理保存绑定到棒和设备机器码的模型权限，列出允许的模型，并通过所有者自己的 LLM 服务流式执行一次请求。棒端注册一个以所有者设备命名的提供者，并在访问结束时移除它。提供者密钥和地址永远不会到达棒端。

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

在所有者设备上挂载所有者代理，在棒上挂载棒端提供者。

### When to choose it

当 USB 棒需要通过已验证所有者设备使用模型，同时不接收提供者密钥或地址时，选择此包。它依赖 `@deepseek-ai/dsh-api-stick-access` 的棒访问批准。

### Minimal configuration

```yaml
- id: llm-shared
  name: "@deepseek-ai/dsh-llm-shared"
  config:
    storePath: ~/.dsh/stick-access/model-permissions.json
- id: llm-shared-stick
  name: "@deepseek-ai/dsh-llm-shared/stick"
```

| Field | Default | Meaning |
|---|---|---|
| `storePath` | `$DSH_HOME/stick-access/model-permissions.json` | 所有者权限文件。 |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`protocol.ts` 负责 `model` 流头、按行分隔的线消息、严格请求校验、有界行读取和文本清理。`permissions.ts` 负责原子 0600 权限存储，并在文件损坏时失败关闭。`owner.ts` 是 `llmShared` Host 服务：通过 `serveApproved` 提供 `model` 流类型，逐请求检查权限，执行可选的每日令牌上限，并通过所有者的 LLM 服务流式执行。`remote-service.ts` 暴露仅所有者可用的 `llmShared` Remote 命名空间：它检查已保存的授权和可提供的模型，校验每日上限，并在保存期间授权消失时拒绝留下可用权限。`remote-types.ts` 保存客户端安全视图和转发的 `llm-shared/changed` 事件。`stick.ts` 监视棒访问客户端，注册一个名为 `via <device name>` 的提供者，并通过 `openApproved` 转发请求。

| File | Responsibility |
|---|---|
| `src/protocol.ts` | 线消息、限制、校验和文本清理。 |
| `src/permissions.ts` | 原子权限存储与失败关闭加载。 |
| `src/owner.ts` | 所有者代理服务和 `model` 流处理器。 |
| `src/remote-service.ts` | 模型权限的仅所有者 Remote 命名空间。 |
| `src/remote-types.ts` | 客户端安全视图与转发事件类型。 |
| `src/stick.ts` | 棒端提供者适配器与生命周期插件。 |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Stick access package](../../api/stick-access/README.zh.md) — 批准、授权以及 `serveApproved`/`openApproved` 流接口。
- [Relay package](../../api/relay/README.zh.md) — 加密链路、流和背压。
- [LLM package](../llm/README.zh.md) — 提供者注册、分块和失败码。

-----

<a id="model-experience"></a>
## Model Experience

间接地，通过所有者设备自己的模型适配器，它们负责所有模型可见渲染。

#### KV Cache effect

无直接影响；所有者设备的适配器负责任何请求前缀变化。

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **每日用量按提供者报告的数据统计。** 在上限以下开始的请求可能在结束时超过上限。
- **只接受同一链路上传的图片。** 棒先上传图片字节；所有者设备拒绝不是通过该链路收到的引用。

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

测试使用脚本化 LLM 适配器、真实本地 `RelayServer` 以及真实的所有者和棒访问类。覆盖流式传输、大消息、取消、链路丢失、权限、每日上限、损坏文件，以及搜索棒收到的所有内容中是否出现提供者密钥和地址。

</details>
