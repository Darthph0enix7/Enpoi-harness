---
description: "The Enpoi Harness brand and operator surfaces for the Web client: brand marks, the Watchtower view, right-sidebar operator tabs, settings sections, the MCP mounts chip, In-Chat task cards."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-brand-enpoi

English | [中文](README.zh.md)

## Summary

Replace the shipped Web brand and add the Enpoi operator surfaces: brand marks in the sidebar and conversation hero, the Watchtower conversation view, right-sidebar Capabilities, Agent Models, Subagent Sessions and Git tabs, Orchestration, Dynamic and Permissions settings, the session-header MCP mounts chip, and In-Chat task cards. Terminal tabs and the bottom terminal dock belong to `@deepseek-ai/dsh-client-ui-sidebar-terminal`.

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

Mount the package as a client plugin row beside the upstream conversation, sidebar, tool, and model-directory plugins it declares in `dsh.client.inject`. It has no configuration of its own; the operator data it edits lives in the `enpoi-orchestration` settings namespace.

### When to choose it

Choose it for a deployment that wants the Enpoi brand and operator cockpit instead of the shipped brand occupants. A deployment that only needs the upstream Web surfaces omits this row and keeps the official brand plugin.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`src/client/index.ts` registers every occupant inside one Cordis effect chain: brand marks, the Watchtower `conversation.view`, the keyed `sidebar.right.pane.tab` bodies, the `settings.section` pages, the session-header chip and keyed `tool.call.toolview` cards. Registrations own their slot identity and order; only the body components are deferred.



The Subagent Sessions tab resolves exactly one root from the selected session's top-most listed parent. Parent catalog metadata fills an absent parent and supplies a creation time when the list row has none; competing catalog claims leave ancestry unresolved. Sibling rows order running children first, then the latest update or creation time, with a stable id tie-break, while each subtree stays contiguous. The 50-row cap keeps the current row and its ancestors visible, and a selected row missing during a pending list snapshot retains only the same session's last tree. Idle rows are not marked done without `subagentTiming.lastTurnCompleted`.

Package-local dynamic imports compile to `require.async("./client.<name>.js")`; the emitted entry keeps only the shared modules it imports statically. `package.json` publishes `lib/client.*.js` so the chunks travel with the package.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Right Sidebar](../ui-sidebar-right/README.md) — the tab registry these bodies register into.
- [Slots](../ui-slots/README.md) — slot declaration, registration order, and composed props.
- [Client bundle preset](../tsdown.client.ts) — dynamic chunk compilation and CSS ownership.

<a id="model-experience"></a>
## Model Experience

### Browser operator surfaces

#### What the model sees

None; this package registers no model-facing input. Operator edits travel to the `enpoi-orchestration` settings document and never enter a prompt, tool schema, or session event through this package.

#### Token effect

None; no prompt text, tool schema, or result rendering is contributed.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- A body chunk arrives on first open of its tab or settings section, so that first open waits for one network round trip; there is no prefetch or hover warm-up.
- A failed chunk fetch shows the localized retry control; a user who never retries sees the failure until the surface remounts.
- Shared modules imported by the entry still load with it, so only the bodies listed above defer; moving a shared store behind a chunk would change registration-order behavior.
- The brand package occupies upstream slots at fixed priorities; a second occupant at the same priority fails loudly at load instead of merging.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

No runtime invariant: the package retains no mutable state, and its slot occupants install and leave through one transactional effect. The client entry's static import graph is covered by `scripts/client-boot-budget.spec.ts`.

</details>
