---
description: "Web GUI 的模型选择：/model 弹窗与 composer 模型位共用一份按提供方分组的会话级目录；供模型路由的用户与维护者阅读。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-model-selection

[English](README.md) | 中文

桌面端产品事件使用可选的[产品埋点服务](../product-analytics/README.zh.md)，不包含普通 Web 交互。

## 概述

Web GUI 允许用户通过 `/model` 弹窗或 composer 模型控件切换既有会话使用的模型与推理（reasoning）强度。两个界面呈现同一组按提供方分组的选择；所选模型决定可用的推理强度名称与默认值。完整选择从下一次请求开始生效；运行中的步骤保留其启动时的模型与推理强度。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

DeepSeek 账号和 API Key 路由显示为独立提供方分组，各自展示相同的已配置模型目录。

未选择模型或已保存的选择不在目录中时，composer 以常规字重显示“请选择模型”，并隐藏推理强度文案。点击后直接打开模型列表，Escape 和 Shift+Tab 关闭列表。目录为空时，模型菜单不显示，也不进入无障碍树；状态区域显示“暂无可用模型”

与 `ui-conversation` 及命令包一起挂载本插件；composer 随即在待处理指示器旁显示模型位，`/model` 则以弹窗打开同一份目录。模型位菜单打开期间，`↑`／`↓` 在可见行间移动焦点，`Home`／`End` 跳到第一行与最后一行，键入字符则聚焦下一个显示名以该前缀或其中某个词段开头的行。Enter 选定焦点行，Escape 关闭菜单并将焦点还给触发器。已折叠的分组不渲染行，因此焦点巡览绝不会落入其中。所选模型可用时，composer 显示目录中的模型名称；模型或提供方被删除时（包括账号退登），改为显示已保存的 `provider/model` ID。保存的提供方、模型和推理强度均保持不变。

鼠标选择沿用浏览器原生点击及其取消行为；仅按下按钮不会选定。打开菜单时聚焦搜索框，再次点击触发按钮会关闭菜单并把焦点还给它。选择被拒绝后菜单保持打开，便于改选其他行。

搜索框按模型名称、模型 ID、分组标签、选择器成员或收藏名称过滤提供方分组、收藏与模型组。查询非空时，每个命中的分组默认展开，零命中的分组从列表中消失。每个分组标题始终是原生切换控件并带 `aria-expanded`；仅在展开时通过 `aria-controls` 暴露内容 id。用户在查询期间折叠的分组在该次查询余下时间内保持折叠，继续输入也不改变。清空查询会丢弃这些临时选择并精确恢复搜索前保存的折叠状态；临时展开绝不会写入保存的偏好。未搜索时打开菜单遵循保存的偏好，包括含有当前所选模型的已折叠分组。

选择器应用 Host 规则引擎解析出的可见性映射，经 settings artifact 通道（`settings.describeArtifact`）按修订感知读取，并在任一输入命名空间收到设置文档更新时重读；没有该通道的 Host 走旧版 `enpoi-orchestration.catalogRules.resolved` 文档读取；若读取结果与已发布的映射相同则不重绘任何内容。

收藏和提供方顺序在各客户端间跟随 Host 设置；最近使用记录和折叠状态仅保存在浏览器中。点击星标只会添加或移除对应的收藏项。向上拖动时，将指定项放在目标项紧前方；向下拖动时，则放在目标项紧后方，其他项维持最新顺序。尚未保存顺序的提供方按目录顺序排在已保存的提供方之后。若移动涉及的某个已保存项后来被移除，则不执行该次移动。

### 模型与推理强度

模型按提供方分组。composer 菜单显示模型与推理强度名称，DeepSeek 账号排第一，DeepSeek 排第二，第三方提供方保持目录原有顺序。仅当同一显示名或模型 ID 也由另一提供方提供时，行内才出现低调的提供方标签；行的无障碍名称与提示始终包含提供方。所选模型触发器按同一份完整目录冲突规则在模型名旁附加提供方，因此过滤时标签不会变化；冲突判断读取完整已加载目录，而非过滤后的行。导航箭头使用 `--dsw-alias-menu-icon` 文本色。`/model` 弹窗显示提供方名称与目录说明；其中两个内置 DeepSeek 模型的说明使用当前语言，外部提供方说明保持原文。弹窗仅在所选模型明确提供该等级时保留会话已保存的推理强度，否则交由模型解析自身默认值；composer 随后可以选择任一已公布的推理强度。仅当目录披露了上下文窗口时行内才显示容量；路由默认回退值标记为假定，未披露的窗口不显示尺寸，模型 ID 从不用来推断容量。目录记录未经验证的行会明确标注；下拉行保持简洁，不堆叠冗余的模态标记。适配器没有推理元数据时不提供可选等级；若已保存的选择仍带有该模型无法接受的推理强度，Effort 行会显示该过期值，并提供将其清除的“Default”操作。不存在任意推理强度输入。

展开的控件无法排在同一行时，composer 将模型与推理强度文字替换为模型图标；空间足够后恢复文字。触发器的无障碍名称、提示和菜单仍提供完整选择。

即使当前直接选中的路由正好是某模型组的首个路由，选择该模型组仍会将其设为当前选项。改为选择具体路由则会清除模型组分配。

### 不可路由的会话

目录可用性不会阻止使用已保存选择发送消息；请求执行负责报告凭据缺失或模型不可用。刷新及刷新失败期间保留上次显示的选择和分组。Host 重置时清空这些显示。退登后选择器隐藏账号提供方，同时保留已保存的提供方／模型 ID 和推理强度。再次登录且该模型可用时恢复目录名称。既有会话日志保持不变。

### 选择失败

当会话被其他写句柄占用时，模型选择失败提示用户退出其他正在运行的 DSH 后重试。

会话级列表 slot `conversation.input.model.options` 在模型与推理等级选项下方追加控件。每个可交互的贡献项都应渲染为 `button`，role 取 `menuitem`、`menuitemradio` 或 `switch`；方向键与 Tab 只会到达这些行。贡献项调用 `openPane({ key, title })`，显示注册到会话级 keyed slot `conversation.input.model.pane` 的内容；入口按钮的 `data-model-menu-pane` 必须与注册键一致。一级与二级贡献项均收到 `locked`、`reportFailure(message)` 和 `dismiss()`：锁定包含模型或推理等级保存中状态，失败由菜单宿主的 toast 提示，关闭时同步聚焦触发按钮，供贡献方随后打开其他浮层。设置与确认逻辑由贡献插件负责。一级与二级面板共用 240px 宽度，并保持视口两侧的 12px 边距；模型与推理等级列表仍按内容定宽。菜单把二级面板呈现为以 `title` 命名的分组；面板自行设置初始焦点，未设置时焦点停留在菜单容器上。Escape 将焦点还给入口行；Tab 关闭二级面板而不激活开关。

-----

<a id="understand-the-implementation"></a>
## 理解实现

菜单采用共享 `MenuSurface` 材质，包括用于背景模糊的 macOS 底层；自定义内容遵循[菜单规则](../../../docs/web-styling.zh.md#component-rules)。composer 菜单通过 body portal 使用 fixed 定位及 CSS Anchor Positioning，要求浏览器支持 `anchor-name`、`position-anchor` 和 `anchor()`。触发按钮和菜单共享唯一的锚点名称。CSS 优先将菜单放在按钮上方，右边缘对齐、间距为 8px，并将菜单限制在布局视口的 12px 内边距及桌面窗口边框间距内。桌面页面缩放导致 sticky 输入区重新布局时，面板仍保持与触发器的间距。定位不通过 JavaScript 读取按钮矩形或追踪视口变化。双指缩放时菜单随页面一起缩放，可以超出视觉视口，包括键盘打开时。模型名称超出面板宽度时以省略号截断，角标保持可见。模型与推理等级列表在面板高度限制内纵向滚动。

<details>
<summary>实现细节——点击展开</summary>

composer 的 `ModelSelect` 与 `/model` 选项构建器共用[提供方排序](src/client/provider-order.ts)，两个搜索框均在每个提供方内使用共享的[文本搜索](../../util/text-search/README.zh.md)。命令通过 [popupSelect API](../ui-commands/README.zh.md#use-this-package) 提供可选分组；两个入口均使用 `MenuGroup`，并在渲染分组变化时重建其吸顶观察器。命令弹窗撑满 composer 浮层，按钮则保留紧凑菜单。

两个入口共用一份由 `ModelDirectoryResolver`（`ctx.modelDirectories`）持有的会话级目录：`/model` popupSelect 贡献项（经 `ctx.commandUi` 注册）与 composer 的具名 `conversation.input.model` 位都经 `session.models` 加载会话的可用目录、经 `session.selectModel` 通过同一个 `ModelDirectory` 实例提交，因此任一入口所做的切换正是另一个入口接下来显示的。目录加载与选择共享一个代次计数器，旧响应不会覆盖新结果。目录把最近一次提交的选择发布为 `pending`，直到它完成或被连接重置作废；连接重置丢弃所有常驻投影，并在显示前重新拉取 Host 恢复的选择。目录按会话惰性解析，随会话作用域一并 dispose（资源释放）；已寻址 subagent 会话不公开任一入口。每份常驻目录都会直接在转发的 `llm/adapters-updated`、`llm/models-updated`、`settings/document-updated` 与凭据更新事件上重拉。

选择器在启动、文档失效和重新连接时读取 `enpoi-orchestration.uiPreferences`。界面在最近确认的设置上显示待确认的修改；若发生冲突，则重新读取设置后重试。每次 `settings.update` 都校验修订号且仅合并一个偏好字段，同一修订号的请求也会独立处理；而 Host 可以合并同一修订号的 `settings.mutate` 请求。失败或属于已替换连接的修改不再显示为待确认。已配置命名空间中缺失的字段视为空列表；若命名空间不存在，偏好仅保存在浏览器中。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当仅了解模型界面还不够时，请阅读以下页面。这些页面从浏览器界面逐步深入到命令弹窗外壳与选择约定。

- [ui-commands](../ui-commands/README.zh.md)——`/model` 贡献项注册进的 popupSelect 外壳。
- [ui-conversation](../ui-conversation/README.zh.md)——声明 composer 的 `conversation.input.model` 位。
- [dsh-agent-default-model](../../core/agent-default-model/README.zh.md)——为从未选择的会话提供默认模型的默认模型服务。
- [客户端包映射](../README.zh.md)——相邻的浏览器 UI 包。

-----

<a id="model-experience"></a>
## 模型体验

两个入口提交的 `session.selectModel` 选择会间接影响模型：Host 会在下一次提示词组装边界为完整的 `ModelSelection` 创建快照，并负责使其对模型生效；运行中的步骤则保留已组装的选择。

#### KV Cache 影响

切换路由可能减少提供方侧后续请求的缓存复用，或使其失效；提示词前缀本身不受影响。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

这些限制界定了当前模型选择界面。它们是当前包约束，不是通用模型路由器对比或任务积压。

- **无创建期或已寻址 subagent 选择**——两个入口都要求既有普通会话的 agent（智能体）；没有可纳入会话创建的草稿阶段模型选择，subagent 继续执行也有意不公开独立的模型选择约定。
- **目录名仅供呈现**——选择与持久化使用提供方／模型／推理强度 id；目录查询或确切模型元数据查询失败的提供方以不可选失败行列出，重新加载前保持原样。
- **不能任意输入推理强度**——composer 仅提供确切模型由适配器公布的推理强度，另有一个清除模型无法接受的已保存推理强度的“Default”操作；除此之外，适配器没有推理元数据时不显示 Effort 行。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

无。

</details>
