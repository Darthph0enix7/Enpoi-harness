# 18 — Divergences register and upstream sync

Read this before merging upstream, adopting an upstream surface, or changing a
fork decision. The register is the contract; a silent adopt is how fork
behaviours were lost before.

## The register

`$REPO/ENPOI-DIVERGENCES.md` is the repository-local decision log. Each row names
an area, the **Enpoi contract**, the upstream default, and the merge action.
Silence means "adopt upstream by default"; any deliberate deviation must have a
row. The full tool-surface inventory (D1–D18) lives outside the repo in
`~/dsh-migration/52-tool-surface-inventory.md`.

Current owner-visible rows (read the file for the full text):

| Row | Area | Invariant |
|---|---|---|
| D19 | Terminal | Enpoi `enpoi-terminal` + `ui-brand-enpoi` terminal; never re-add upstream `terminal-controller`/`ui-sidebar-terminal`. |
| D20/D29 | Model picker | One-level Enpoi picker + adjacent effort pill; not upstream's two-level root menu. |
| D21 | Keyless default | Live Kilo catalogue resolution, cached, self-healing. |
| D23 | Tailnet access | Tailscale origins admit tokenless with a stable operator identity; non-trusted keep token/cookie. Peer auth stays. |
| D25 | Files | Upstream searchable navigator + fork row operations; no second tree/manage toggle. |
| D26 | Peer client | Keep the bridge client's probe/repair/error contract; import shared schema constants. |
| D30–D32 | Feedback | One Enpoi pipeline, redacted before every destination, current event shape. |
| D33 | MCP registries | Manager is source of truth; Enpoi guard reads it as the allowed world. |
| D34/D37 | Session header | Inline subagent/job actions; no "More actions" ellipsis; panel not a duplicate. |
| D36 | Default model | Free group survives first boot; declared selector groups are valid references. |
| D38 | Node floor | `^24.22.3 || >=26.13.1` is enforced end-to-end. |
| D41 | Office | Office stays opt-in; the three composed rows stay disabled. |
| D42 | Council fence | Debaters get read-only research, no fleet control/tool groups/MCP/present. |
| D45 | New-session preset | The composer picker is the only preset control; upstream hero chip is not registered. |
| D46 | Remote connection | Web Remote connection advertises the same reachable URL; TUI shows read-only status. |

## Merge protocol

1. **Name the invariant at risk** for every upstream change touching a row.
2. **Decide port vs adopt explicitly** in the merge notes; update the register
   with the date and commit.
3. Port the upstream change onto the fork surface when the row says keep.
4. Re-run the gates in doc 11 and the relevant TUI re-import (doc 17).

## Upstream sync checklist (0.2.x shown)

- Merge upstream into the merge branch; resolve presets/profiles with the
  layered config (profile patch rows, not edits to installed bundles).
- Re-read every D-row the upstream diff touches; run
  `tests/preset-prompt-parity.spec.ts` after any persona edit (cache-prefix law).
- Re-import the TUI (doc 17) when the engine contract, event allowlist, or a
  surface the TUI renders changed.
- Regenerate the host-side patch used for the integrated tree and dry-run it
  before building.
- Build exactly as CI does (`build:official`, `build-enpoi-tui.sh`, package and
  profile-template gates, pruned-tree smoke), then run an upgrade rehearsal on a
  scratch `$DSH_HOME`.
- Record the outcome in the register/report; push both the release branch and the
  TUI branch.
