/**
 * Re-export shim: the Host attach/RPC carrier lives in `src/agent/` so the
 * neutral adapter layer (and therefore the settings UI) can share the exact
 * same transport without importing a backend directory.
 * @module enpoi/client
 */
export * from '../../agent/enpoi-client.js'
