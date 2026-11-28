---
description: "Model selection for the Web GUI: the /model popup and the composer model seat over one per-session provider-grouped directory; for users and maintainers of model routing."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-model-selection

English | [中文](README.zh.md)

Desktop product events use the optional [product analytics service](../product-analytics/README.md); ordinary Web interactions are excluded.

## Summary

The Web GUI lets users switch the model and reasoning effort for an existing session through either the `/model` popup or the composer's model control. Both surfaces present the same provider-grouped choices, and the selected model determines the available effort names and default. A complete selection applies to the next request; a running step keeps the model and effort it started with.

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

DeepSeek account and API-key routes appear as separate provider groups, each exposing the same configured model catalog.

When no model is selected or the saved selection is absent from the catalog, the composer shows “Select model” in regular weight and hides the reasoning effort caption. Clicking it opens the model list directly; Escape and Shift+Tab close it. An empty catalog hides the model menu from display and the accessibility tree and displays “No models available.” in a status region.

Mount this plugin alongside `ui-conversation` and the commands package; the composer then shows the model seat next to the pending indicator, and `/model` opens the same directory as a popup. While the seat's menu is open, `↑`/`↓` walk the visible rows, `Home`/`End` jump to the first and last rows, and typing focuses the next row whose display name starts with the typed prefix or one of its word segments. Enter selects the focused row and Escape closes the menu and returns focus to the trigger. Collapsed groups render no rows, so the walk never lands inside one. The composer shows the catalog name while the selected model is available, and its saved `provider/model` ID when the model or provider is removed, including account sign-out. The stored provider, model, and reasoning effort remain unchanged.

Mouse selection uses native browser clicks, including their cancellation behavior; a press alone never selects. Opening the menu focuses its search field, and clicking the trigger again closes the menu and returns focus there. A rejected selection leaves the menu open so another row can be chosen.

The search field filters provider groups, favorites, and model groups by model name, id, group label, selector member, or favorite name. While a query is active every matching section expands by default and a section with no match leaves the list. Each section header remains a native toggle with `aria-expanded`, and the body id is exposed through `aria-controls` only while expanded. A section the user collapses during a query stays collapsed for the rest of that query, including after further typing. Clearing the query drops those temporary choices and restores the saved pre-search collapse state; temporary expansion is never written to the saved preference. Opening without a query respects the saved preference, including a collapsed group that holds the selected model.

The picker applies the Host rules engine's resolved visibility map, read revision-aware through the settings artifact channel (`settings.describeArtifact`) and re-read when a settings document update lands on either input namespace; a Host without the channel is read through the legacy `enpoi-orchestration.catalogRules.resolved` document, and a read resolving to the already-published map repaints nothing.

Favorites and provider order follow the Host's settings across clients; recents and collapsed sections stay in the browser. A star click requests that specific favorite be added or removed. A drag places the named item immediately before its target when moved up, or after it when moved down, leaving other items in their latest order. Providers not yet in the saved order start in catalog order after saved providers. A move does nothing if a previously saved item it refers to has since been removed.

### Model and effort

Models stay grouped by provider. The composer menu shows model and effort names, with DeepSeek Account first and DeepSeek second; third-party providers retain their catalog order. A quiet provider tag appears on a row only when its display name or model id is also offered by another provider. The row's accessible name and title always name the provider. The selected-model trigger adds the provider beside the model name under the same full-catalogue collision rule, so the label does not change while filtering; collision detection reads the full loaded catalogue, never the filtered rows. Navigation chevrons use `--dsw-alias-menu-icon`. The `/model` popup shows provider names and catalog descriptions; it localizes the two built-in DeepSeek descriptions and leaves external provider descriptions verbatim. The popup carries the session's saved effort only when the selected model explicitly offers that level, and otherwise lets the model resolve its own default; the composer can then choose any advertised effort. A row shows a context size only when the catalog discloses one; a route-default fallback is tagged as assumed, an undisclosed window shows no size, and a model id never implies a capacity. A row whose catalog record is unverified says so, while the dropdown rows stay clean and omit noisy modality tags. An adapter without reasoning metadata offers no selectable level; if the saved selection still carries an effort that model cannot take, the Effort row shows that stale value with a provider-default action that clears it. There is no arbitrary effort input.

The composer replaces the model and effort text with the Models icon when the expanded controls cannot share one line, and restores the text when space permits. The full selection remains available in the trigger's accessible name, tooltip, and menu.

Selecting a model group assigns that group even if its first route is already selected directly. Selecting the concrete route instead clears the group assignment.

### Unroutable sessions

Catalog availability does not block sending with a saved selection; request execution reports missing credentials or unavailable models. Refreshes and refresh failures retain the last displayed selection and groups. A Host reset clears that display. Sign-out hides the account provider from the picker while preserving the saved provider/model ID and reasoning effort. Signing in restores the catalog name when that model is available again. Existing session logs remain unchanged.

### Selection failures

When another writer owns the Session, model-selection failures tell the user to quit other running DSH instances and retry.

The session-scoped `conversation.input.model.options` list appends root controls below model and reasoning options. Render each interactive entry as a `button` with role `menuitem`, `menuitemradio`, or `switch`; Arrow keys and Tab reach only those rows. Entries call `openPane({ key, title })` to show content registered in the session-scoped keyed `conversation.input.model.pane` slot; the invoking button's `data-model-menu-pane` must match the key. Root and detail entries receive `locked`, `reportFailure(message)`, and `dismiss()`: the lock includes model or effort saves, failures use the menu owner's toast, and dismissal focuses its trigger synchronously before another overlay opens. Contributing plugins own settings and confirmation logic. Root and detail panes share a 240px width within 12px viewport insets; model and effort lists remain content-sized. The menu exposes a detail pane as a group named by `title`; the pane places its own initial focus, and focus otherwise stays on the menu surface. Escape returns focus to the invoking row; Tab closes a detail pane without activating its switch.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

Menus use the shared `MenuSurface` material, including the macOS backing for background blur; custom content follows the [menu rules](../../../docs/web-styling.md#component-rules). The composer menu uses a fixed body portal and CSS Anchor Positioning, which requires browser support for `anchor-name`, `position-anchor`, and `anchor()`. The trigger and menu share a unique anchor name. CSS prefers the position above the trigger with right edges aligned and an 8px gap, and keeps the menu within the layout viewport's 12px insets and desktop frame clearance. The trigger gap is preserved when desktop page zoom reflows the sticky composer. No JavaScript reads the trigger rectangle or tracks viewport changes for this placement. Pinch zoom scales the menu with the page; it may extend beyond the visual viewport, including while the keyboard is open. Model names ellipsize within the panel width while badges stay visible. Model and reasoning-effort lists scroll vertically within the panel height limit.

<details>
<summary>Implementation internals — click to expand</summary>

Two entries over ONE per-session directory owned by `ModelDirectoryResolver` (`ctx.modelDirectories`): the `/model` popupSelect contribution (registered through `ctx.commandUi`) and the composer's named `conversation.input.model` seat both load the session's available directory through `session.models` and submit through `session.selectModel` via the same `ModelDirectory` instance, so a switch made in either entry is what the other shows next. Directory loads and selections share a generation counter so an older response never overwrites a newer one. The directory publishes the latest submitted selection as `pending` until it settles or a connection reset invalidates it; a connection reset drops every resident projection and repulls the Host-restored selection before display. Directories are per-session, resolved lazily, and disposed with the session scope; addressed subagent sessions expose neither entry. Every resident directory refetches directly on forwarded `llm/adapters-updated`, `settings/document-updated`, and credential update events. Search-time collapse choices live in component state keyed by section and are dropped when the query clears; the provider-name collision set is derived once per loaded catalogue and read by rows, favorites, recents, and the trigger.

The picker reads `enpoi-orchestration.uiPreferences` on startup, document invalidation, and reconnect. It displays pending edits over the last confirmed view and retries a conflict against freshly read settings. Each revision-fenced `settings.update` merges just one preference field and keeps same-revision requests separate; the Host can coalesce `settings.mutate` requests at the same revision. An edit that fails or belongs to a replaced connection is no longer displayed as pending. Missing fields in a configured namespace mean empty lists; without the namespace, the preferences stay browser-local.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the model surface is not enough. They move from the browser surfaces to the command popup shell and the selection contract.

- [ui-commands](../ui-commands/README.md) — the popupSelect shell the `/model` contribution registers into.
- [ui-conversation](../ui-conversation/README.md) — declares the composer's `conversation.input.model` seat.
- [dsh-agent-default-model](../../core/agent-default-model/README.md) — the default-model service for sessions that never choose.
- [Client package map](../README.md) — adjacent browser UI packages.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the `session.selectModel` selection both entries submit: the Host snapshots the complete `ModelSelection` at the next prompt-assembly boundary and owns the model-visible effect, while a running step keeps its assembled selection.

#### KV Cache effect

Switching the route can reduce or invalidate provider-side cache reuse for subsequent requests; the prompt prefix itself is untouched.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define the current model surface. They are current package constraints, not a general model-router comparison or a task backlog.

- **No create-time or addressed-subagent selection** — both entries require an existing ordinary session's Agent; there is no draft-phase model choice to fold into session creation, and subagent continuation deliberately exposes no independent model-selection contract.
- **Directory names are presentation-only** — selection and persistence use provider/model/effort ids; a provider whose catalog or exact-model metadata lookup fails lists as an unselectable failure row until reload.
- **No arbitrary effort input** — the composer offers only the exact model's adapter-advertised levels; an adapter without reasoning metadata leaves the Effort row absent.
- **Badges label the composer seat only** — `/model` popup rows, the trigger's accessible name, and its tooltip keep the plain catalog name.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
