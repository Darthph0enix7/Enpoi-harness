/**
 * Static description of the Enpoi backend (spike).
 *
 * Pure data, zero runtime imports: the build-time index imports it on every
 * boot. The Enpoi backend attaches to an already-running Host over the Host's
 * public Connection RPC; it imports no vendor package and owns no native
 * channel, so both declarations are explicit.
 */
import type { BackendManifest } from '../../agent/backend-manifest.js'

export const manifest: BackendManifest = {
  id: 'enpoi',
  label: { kind: 'literal', text: 'Enpoi' },
  shortLabel: 'Enpoi',
  product: 'enpoi-host',
  inTree: true,
  backendExport: 'enpoiBackend',
  vendorPackages: [],
  // The session surfaces this backend serves through the Host's public
  // Remote API: approval waterfalls, user questions, the model catalog +
  // selection, reasoning effort, the agent-preset roster, context usage,
  // background jobs, rename and fork.
  capabilities: ['permissions', 'questions', 'models', 'effort', 'presets', 'context', 'tasks', 'subagents', 'rename', 'fork'],
  grants: [],
  // The Host owns the session; Web tabs and any number of TUI terminals attach
  // to the same live transcript. No per-terminal writer lease exists to defend.
  sharedSessions: true,
}
