/**
 * Device-to-device peer API: the narrow serving namespace, the pairing store,
 * the derived execution latch, the ask registry, and the caller bridge.
 *
 * @module @deepseek-ai/dsh-api-peer
 */

export {
  ConnectionsService,
  Config as ConnectionsConfigSchema,
  apply as applyConnections,
  enqueueConnectionCommand,
  isLoopbackAuthority,
  remoteGateRefuses,
} from './connections/service.ts'
export { ConnectionsSyncEngine } from './connections/sync/engine.ts'
export type { SyncBundles, SyncBundle, SyncCredentials, SyncEngineDeps, SyncPathOp, SyncSettings } from './connections/sync/engine.ts'
export { GENERAL_SETTINGS_NAMESPACES } from './connections/sync/engine.ts'
export { MIN_WIRE_PROTOCOL_VERSION } from './connections/sync/formats.ts'
export { SyncStateStore, syncStatePath } from './connections/sync/state.ts'
export {
  SYNC_CATEGORIES,
  SYNC_MODES,
  defaultModes,
  type SealedValue,
  type SyncCategoryId,
  type SyncConflict,
  type SyncItemMeta,
  type SyncLogEntry,
  type SyncManifest,
  type SyncManifestCategory,
  type SyncManifestItem,
  type SyncMode,
  type SyncPairState,
  type SyncPairStatus,
  type SyncPendingDeletion,
  type SyncPinRow,
  type SyncPullRequest,
  type SyncPullValue,
  type SyncPushRequest,
  type SyncPushResult,
  type SyncPushValue,
  type SyncResolution,
  type SyncResolveValue,
  type SyncStateDocument,
  type SyncStatusValue,
  type SyncWireItem,
  type VersionVector,
} from './connections/sync/types.ts'
export type { ConnectionsStatus, ConnectionsPairsView } from '@deepseek-ai/dsh-connections-contract'
export {
  endpointKindOf,
  filterEndpoints,
  hasForwardingHeader,
  isLocalRequest,
  isLoopbackHostname,
  isLoopbackSocketAddress,
  isLoopbackUrl,
  isTailnetHostname,
  rankConnectionEndpoints,
} from '@deepseek-ai/dsh-connections-contract'
export {
  INVITE_PREFIX,
  INVITE_TTL_MS,
  ReplayWindow,
  SEAL_VERSION,
  decodeInvite,
  derivePairSecrets,
  encodeInvite,
  fingerprint,
  generateDeviceKeys,
  open,
  rankEndpoints,
  requestAad,
  safeEqualToken,
  seal,
  signWithIdentity,
  verifyWithIdentity,
  type DeviceKeys,
  type PairSecrets,
  type PublicKeys,
} from './connections/crypto.ts'
export {
  PairStore,
  JOIN_TTL_MS,
  MAX_INVITE_TTL_MS,
  joinProofData,
  type AcceptedJoin,
  type InvitePayload,
  type PairView,
} from './connections/store.ts'
export {
  buildSealedRequest,
  isSealedFollowFrame,
  isSealedRequest,
  openFollowFrame,
  openSealedResponse,
  prepareSealedRequest,
  sealFollowFrame,
  SEALED_HEADER,
  SEALED_PAIR_HEADER,
  type SealedFollowFrame,
} from './connections/transport.ts'
export { transportFailureNeverSent } from './connections/transport-error.ts'
export {
  DeviceTransport,
  rankPairEndpoints,
  type DeviceTransportDeps,
  type TransportCallResult,
  type UsedTransport,
} from './connections/device-transport.ts'
export {
  defaultConnectionsDir,
  defaultIdentityPath,
  ensureIdentity,
  identityPublicKeys,
  isDeviceId,
  readIdentity,
  sanitizeName,
  uniqueAlias,
  writeIdentity,
  type DeviceIdentity,
} from './connections/identity.ts'
export { isLocalPeerAlias, isLocalPeerCall, LOCAL_PEER_ALIAS, LOCAL_PEER_ALIASES, withLocalPeer } from './local-peer.ts'
export {
  DEFAULT_HARNESS_VERSION,
  PEER_METHODS_DIGEST,
  PEER_PROTOCOL_VERSION,
  PEER_SCHEMA_DIGEST,
  PeerService,
  currentPeerAuth,
  withPeerAuth,
  readAuthorizationHeader,
  type AuthenticatedPeerContext,
  type Config,
  type PeerAuthContext,
} from './host.ts'
export {
  PEER_WIRE_DESCRIPTORS,
  WIRE_PROTOCOL_VERSION,
  computePeerMethodsDigest,
  computePeerSchemaDigest,
  type PeerWireFieldDescriptor,
  type PeerWireMethodDescriptor,
} from './wire-schema.ts'
export {
  DEFAULT_JOB_BINDINGS_PATH,
  canonicalCreateJobTuple,
  isValidCredentialRefName,
  jobUpdatePayloadHash,
  requireValidJobId,
  validateCreateJob,
  validateExpiryWindow,
  type JobValidationBounds,
  type PeerJobUpdateReceipt,
  type ValidatedCreateJob,
} from './job-bindings.ts'
export {
  DEFAULT_EXPORT_ROOT,
  checkExportRootAvailable,
  ensureSessionExportDir,
  fetchSessionExport,
  listSessionExports,
  sessionExportDirPath,
} from './export-root.ts'
export {
  DEFAULT_BINDINGS_PATH,
  DEFAULT_PAIRINGS_PATH,
  DEFAULT_WATCHDOG_MS,
  PeerConfigError,
  PeerPairingsStore,
  hashPairingToken,
  parseBearerAuthorization,
  parsePairingsDocument,
  verifyPairingToken,
  verifyRelayProof,
  type EphemeralPairingOptions,
  type LoadedPeerPairings,
  type PeerPairingsStoreOptions,
  type ResolvedPeerPairing,
} from './pairings.ts'
export { PeerAskRegistry } from './registry.ts'
export {
  DEFAULT_INPUT_RECEIPTS_PATH,
  DEFAULT_RECEIPTS_PATH,
  PeerInputReceiptStore,
  PeerReceiptStore,
  createPayloadHash,
  deterministicCreateSessionId,
  inputReceiptKey,
  promptPayloadHash,
  receiptKey,
  type FinalizePeerInputReceipt,
  type PeerInputReceipt,
  type PeerReceipt,
  type PreparePeerInputReceipt,
} from './receipts.ts'
export {
  derivePromptDisposition,
  type PeerPromptDispositionResult,
} from './disposition.ts'
export {
  clampTokenCeiling,
  isRoutingPattern,
  matchesPattern,
  policyAllowsChain,
  policyAllowsModel,
} from './routing-policy.ts'
export {
  PeerLatchFold,
  foldExecutionState,
  isPeerParticipant,
  readHostLatch,
  type HostLatchFacts,
  type PeerFoldEvent,
} from './latch.ts'
export {
  MODEL_HOP_RECORD_TYPE,
  isDebugOnlyType,
  isExposedEvent,
  toPeerRecord,
  toPeerRecords,
} from './exposure.ts'
export {
  debugTargetOf,
  redactSecrets,
  requireDebugExposure,
  requireDescendant,
  serveDebugDiagnostics,
  serveDebugDigest,
  serveDebugSnapshot,
} from './debug.ts'
export {
  PeerClient,
  type PeerBackoff,
  type PeerClientOptions,
  type PeerWebSocket,
} from './client.ts'
export { HARNESS_VERSION } from './version.ts'
export type * from './types.ts'
export { PeerExecService, type PeerExecServiceDeps } from './remote-exec/service.ts'
export { PeerApprovalsService, type HostWideApprovalPage, type PeerApprovalsOptions } from './remote-exec/approvals.ts'
export {
  classifyNeedsUser,
  isFullAccessPairing,
  redactApprovalText,
  requesterOf,
  toolCallArguments,
  type NeedsUserDecision,
  type NeedsUserInput,
  type NeedsUserPolicy,
  type NeedsUserQuestion,
} from './approval-policy.ts'
export { analyzeShellText, destructiveCommandOf } from './remote-exec/shell-policy.ts'
export {
  MAX_APPROVAL_TEXT_CHARS,
  sanitizeApprovalText,
  sanitizeDisplayText,
  stripDisplayControls,
} from './remote-exec/approval-text.ts'
export {
  PeerAdminService, localSleepMode, localUpdateService, readLocalDeviceInfo, writeRestartMarker,
  type LocalDeviceFacts, type LocalDeviceInfoOptions, type PeerAdminServiceDeps,
} from './admin/service.ts'
export { PeerDashboardService, SELF_DEVICE_KEY, adminClientFor, describePeerAdminError, hintFor, isDialablePairing, type PeerDashboardServiceDeps } from './admin/dashboard.ts'
export type * from './admin/types.ts'
export type * from './remote-exec/types.ts'

export { PeerService as default } from './host.ts'

export { PeerShareService } from './share-service.ts'
export {
  applyPeerSettings,
  readPeerSettings,
  DEFAULT_MODEL_NS,
  ORCHESTRATION_NS,
  type PeerSettingsLlm,
  type PeerSettingsSeam,
  type SettingsOp,
} from './settings-control.ts'
export type { PeerShareListValue, PeerShareSetRequest, PeerShareSetValue } from './types.ts'
