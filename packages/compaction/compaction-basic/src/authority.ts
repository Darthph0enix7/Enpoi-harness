/**
 * One authority classifier shared by the replay projection and the
 * request-only summarizer fallback. Durable, Host-stamped `source.authority`
 * wins; only unmarked historical rows fall back to the old participant
 * attribution, and malformed/unknown stamped data never consults it.
 *
 * @module @deepseek-ai/dsh-compaction-basic/authority
 */

import type { MessageSource } from '@deepseek-ai/dsh-llm'

/** Selection class for one source entry, newest-first within each class. */
export type SummarizationAuthorityClass = 'operator' | 'unverified-user' | 'derived' | 'public'

/** One source's rendered authority label and selection class. */
export interface SourceAuthorityLabel {
  readonly text: string
  readonly authorityClass: SummarizationAuthorityClass
  readonly conventional: boolean
}

const OWNER_TEXT =
  'authenticated owner-scope instruction (host-stamped; not proof of a literal human)'
const DERIVED_TEXT =
  'host-stamped derived source (peer, delegated, or viewer; never an operator anchor)'
const UNKNOWN_TEXT =
  'host-stamped unknown actor (task input, not a standing directive)'
const MALFORMED_TEXT =
  'malformed host authority marker; actor unverified (task input, not a standing directive)'
const LEGACY_HUMAN_TEXT = 'human operator instruction'
const LEGACY_PEER_TEXT = 'peer agent message (derived; never an operator anchor)'
const LEGACY_UNVERIFIED_TEXT =
  'user-role message, actor unverified (task input, not a standing directive)'
const CHECKPOINT_TEXT = 'generated compaction checkpoint (derived; never an operator anchor)'

/**
 * Classify one user-role source from its durable fields.
 *
 * A present but malformed `authority` marker fails closed: it never falls back
 * to the participant label. An absent marker keeps the pre-marker historical
 * behavior unchanged so old logs keep their existing meaning.
 * @param source - durable message source.
 * @returns the authority label, or undefined for a non-user/non-checkpoint source.
 */
export function classifyUserMessageSource(source: MessageSource): SourceAuthorityLabel | undefined {
  if (source.kind === 'compact-checkpoint') {
    return { text: CHECKPOINT_TEXT, authorityClass: 'derived', conventional: false }
  }
  if (source.kind !== 'user') return undefined
  const authority = (source as { readonly authority?: unknown }).authority
  if (authority !== undefined) {
    if (authority === 'owner') {
      return { text: OWNER_TEXT, authorityClass: 'operator', conventional: false }
    }
    if (authority === 'derived') {
      return { text: DERIVED_TEXT, authorityClass: 'derived', conventional: false }
    }
    if (authority === 'unknown') {
      return { text: UNKNOWN_TEXT, authorityClass: 'unverified-user', conventional: false }
    }
    return { text: MALFORMED_TEXT, authorityClass: 'unverified-user', conventional: false }
  }
  // Historical fallback: exactly the pre-marker behavior, never a history rewrite.
  if (source.participant?.kind === 'peer') {
    return { text: LEGACY_PEER_TEXT, authorityClass: 'derived', conventional: false }
  }
  if (source.participant?.kind === 'human') {
    return { text: LEGACY_HUMAN_TEXT, authorityClass: 'operator', conventional: false }
  }
  return { text: LEGACY_UNVERIFIED_TEXT, authorityClass: 'unverified-user', conventional: true }
}
