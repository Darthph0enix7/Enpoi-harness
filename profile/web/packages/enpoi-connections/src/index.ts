/**
 * Profile entry for the symmetric pairing service. The implementation lives in
 * `@deepseek-ai/dsh-api-peer` beside the peer host it feeds.
 * @module dsh-enpoi-connections
 */
import { applyConnections, ConnectionsConfigSchema } from '@deepseek-ai/dsh-api-peer'

/** Stable Cordis plugin name. */
export const name = 'enpoi-connections'
/** Routes attach when a webServer exists; no hard Host service is required. */
export const inject: string[] = []
/** Validated plugin configuration. */
export const Config = ConnectionsConfigSchema
/** Mount the connections service. */
export const apply = applyConnections
