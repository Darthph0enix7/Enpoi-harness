# Starter commands — `/automation` and `/plugin` routing

Branch: `enpoi/starter-commands` (from `enpoi/stable` / `502a35da30`, `0.2.3-enpoi.2`).
Scope: Web `ui-schedule`, `ui-entry-customization`, `ui-agent-preset`; creator persona/doc; tests. TUI inspected, no text change needed.

## What changed

### 1. Automation starters go through `/automation`

`packages/client/ui-schedule/src/client/index.ts`
- The Automation page `New` entry prefills the fresh Creator composer with `/automation ` (cursor at end).
- Each `recommend.*` tile prefills `/automation <recommend.*.prompt>`.
- Send is adjudicated exactly like a typed `/automation …` line: `ui-commands` `matchEnter` dispatches the client contribution with the trailing args.
- The command run keeps the localized opening for a typed/bare request, but sends the eight built-in examples verbatim (they are already complete requests, e.g. `Create an automation task named "Daily brief": …`), so the Creator never receives a doubled “Create an automation task that …”.
- `starterPrefixes` is now `['/automation ', t('host.createPrompt')]`, so a blank Creator session holding one of our `/automation …` drafts is replaced/reused; a genuine unsent draft is still protected.

### 2. Plugin starters go through `/plugin`

`packages/client/ui-entry-customization/src/client/index.ts`, `locales.ts`
- The “Create your plugin” row and the sidebar/conversation/rightbar create entries prefill `/plugin ` (bare command, cursor at end) instead of placement-specific prose.
- All 8 locale dictionaries now share that one general prefill for `createPrompt.sidebar`/`conversation`/`rightbar`; `createPrompt.plugin` remains the localized Creator opening (“Create a new plugin that …”) used by the command.
- Sending expands through the existing `/plugin` command to `Create a new plugin that <trailing text>`, so the Creator recognizes a new-plugin request.
- `starterPrefixes` is now `['/plugin ', t('createPrompt.plugin')]`.

`packages/client/ui-agent-preset/src/client/locales.ts`
- `creatorStarterPrompt` is now `/plugin ` in all 8 locales, so the “Let the agent create a plugin” preset starter uses the same command path.

### 3. Creator recognition

- `profile/web/cordis.patch.yml` creator persona suffix now states that `/plugin` starts a new-plugin brief and `/automation` starts a Host scheduled-task brief, and that the trailing text is the whole request.
- `docs/creator/19-automation-and-remote-connection.md` §3 documents the command-routed starters, the generic `/automation ` prefill, the `/plugin ` counterpart, and replace-not-append draft protection.
- TUI (`/data/enpoi-merge-20261127/work/tui-fork-spike/wt-w7`, `enpoi/wave7`): `/plugin` and `/automation` already hand free text to a fresh Creator session as `Create a new plugin that …` / `Create an automation task that …` (`src/screens/Chat.tsx` `startAuthoringDraft`, `src/commands.ts`). No TUI text changed, so no re-import into `apps/enpoi-tui` was needed.

## Verification

- Unit tests: `vitest run` on `ui-schedule/browser-plugin`, `ui-entry-customization/menu`, `ui-agent-preset/apply`, `ui-workspace/workspaces-service`, `ui-workspace/apply` → **292 passed**. Added a command-run test covering a recommendation sent verbatim and a typed request framed with the localized opening.
- Typecheck: `tsc -b tsconfig.client.json` → exit 0.
- Client build: `pnpm run build:lib:client` → exit 0; `pnpm run build:web` → exit 0.
- Live: scratch Host on `127.0.0.1:3199`, scratch `DSH_HOME`, model `opencode-go/deepseek-v4.1-flash`, headless Chromium.
  - Automation: click `Daily brief` / `Weekly review` → composer showed `/automation Create an automation task named …`, preset Creator → Send → task appeared in the catalog → deleted after confirmation. Also verified the generic `New` entry prefills exactly `/automation `.
  - Plugin: `More → Create your plugin` → composer showed `/plugin `, preset Creator → typed `echoes text in upper case as a tool` → Send → Creator received `Create a new plugin that echoes text in upper case as a tool` and began the plugin workflow (read creator docs, loaded `cordis-plugin-development`, issued Bash) → stopped, no files written.

Evidence (screenshots): `tui-fork-spike/STARTER-COMMANDS-EVIDENCE/`
- `automation-generic-prefill.jpg`, `automation-recommendation-prefill.jpg`
- `automation-task-created.jpg`, `automation-task-deleted.jpg`
- `automation-refined-created.jpg`, `automation-refined-deleted.jpg`
- `plugin-prefill.jpg`, `plugin-typed.jpg`, `plugin-run-creator.jpg`, `plugin-stopped.jpg`

Cleanup: scratch Host stopped; scratch `DSH_HOME` and workspace removed. Live `~/.dsh`, `dsh-web`, `~/Jarvis_V2`, `~/assistant_v2` untouched. Stable/beta not pushed.

## OBSERVATIONS & BUGS

- **No visual command chip for client actions.** `/automation` and `/plugin` are client `commandUi` action contributions. The composer renders a chip only for host `leadingInput` commands (claims); a contribution draft stays literal text. The live UI shows `/automation …` / `/plugin …` as literal leading text, and Enter dispatches the contribution with the trailing args (`matchEnter`), which is the required “as if typed” path. A true chip would require making action contributions claimable in `ui-commands`/`ui-conversation` and widening draft initialization to carry a command token — outside this bounded change.
- **Exact-match special case for the eight examples.** The `/automation` run sends a request verbatim only when it equals one of the localized `recommend.*.prompt` strings; a manually typed variant gets the localized opening. This is deliberate (avoids doubled phrasing) but means a user typing the exact example also gets the verbatim path.
- **TUI/Web typed `/automation` framing differs.** TUI always prepends its localized opening; Web prepends it for typed text but not for the built-in tiles. Both reach the Creator with an unmistakable automation request; the tiles are the only Web starter path exercised.
- **Draft persistence after a starter send.** In one reload a new default (Orchestrator) blank showed a stale `/automation …` draft from the starter. The task still ran on Creator and was created/deleted correctly. Not reproduced deterministically; worth a follow-up if it recurs (look at the starter draft’s persistence and the blank-session reuse boundary).
