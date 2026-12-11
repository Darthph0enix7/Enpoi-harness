/**
 * Strict output schema for one Keeper fold (D3 §4 M3).
 *
 * The JSON shape is fixed so a small free model cannot drift: fields, enums,
 * array bounds and string lengths are all declared here and enforced by
 * `validate.ts`. `KEEPER_OUTPUT_SCHEMA` is also handed to the prompt builder as
 * a compact description of what to emit.
 *
 * @module @deepseek-ai/dsh-context-engine/keeper-schema
 */

/** Directive status in a Keeper output. */
export type KeeperDirectiveStatus = 'active' | 'done' | 'superseded'

/** One user directive, quoted verbatim from a cited user message. */
export interface KeeperDirective {
  seq: number
  quote: string
  status: KeeperDirectiveStatus
}

/** One decision with its reason and the alternatives rejected. */
export interface KeeperDecision {
  what: string
  why: string
  rejected: string[]
  seqs: number[]
  supersedes?: string
}

/** One change with concrete files, commit and test evidence. */
export interface KeeperChange {
  files: string[]
  what: string
  why: string
  commit?: string
  tests?: string
  seqs: number[]
}

/** One error → cause → fix record. */
export interface KeeperFix {
  error: string
  cause: string
  fix: string
  seqs: number[]
}

/** One open item. */
export interface KeeperOpenItem {
  what: string
  seqs: number[]
}

/** One memory candidate fed to project memory. */
export interface KeeperMemoryCandidate {
  fact: string
  category: string
  seqs: number[]
}

/** The complete strict output of one Keeper chunk. */
export interface KeeperOutput {
  title: string
  period: { fromSeq: number; toSeq: number }
  summary: string[]
  userDirectives: KeeperDirective[]
  decisions: KeeperDecision[]
  changes: KeeperChange[]
  fixes: KeeperFix[]
  openItems: KeeperOpenItem[]
  vision: string[]
  memoryCandidates: KeeperMemoryCandidate[]
}

/** Hard field limits enforced by the validator. */
export const KEEPER_FIELD_LIMITS = {
  title: 80,
  periodSeq: Number.MAX_SAFE_INTEGER,
  summaryMin: 1,
  summaryMax: 15,
  summaryBullet: 400,
  directivesMax: 50,
  quote: 400,
  decisionsMax: 50,
  decisionText: 800,
  rejectedMax: 20,
  seqsMax: 100,
  changesMax: 100,
  changeText: 800,
  filesMax: 100,
  file: 1_024,
  fixesMax: 50,
  fixText: 800,
  openItemsMax: 100,
  openItemText: 800,
  visionMax: 20,
  visionText: 800,
  memoryCandidatesMax: 50,
  memoryText: 800,
  category: 64,
} as const

/** The required top-level keys, in prompt order. */
export const KEEPER_OUTPUT_KEYS = [
  'title',
  'period',
  'summary',
  'userDirectives',
  'decisions',
  'changes',
  'fixes',
  'openItems',
  'vision',
  'memoryCandidates',
] as const

/** Compact JSON-schema description embedded in the Keeper prompt. */
export const KEEPER_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [...KEEPER_OUTPUT_KEYS],
  properties: {
    title: { type: 'string', maxLength: KEEPER_FIELD_LIMITS.title },
    period: {
      type: 'object',
      required: ['fromSeq', 'toSeq'],
      properties: {
        fromSeq: { type: 'integer', minimum: 0 },
        toSeq: { type: 'integer', minimum: 0 },
      },
    },
    summary: {
      type: 'array',
      minItems: KEEPER_FIELD_LIMITS.summaryMin,
      maxItems: KEEPER_FIELD_LIMITS.summaryMax,
      items: { type: 'string', maxLength: KEEPER_FIELD_LIMITS.summaryBullet },
    },
    userDirectives: {
      type: 'array',
      maxItems: KEEPER_FIELD_LIMITS.directivesMax,
      items: {
        type: 'object',
        required: ['seq', 'quote', 'status'],
        properties: {
          seq: { type: 'integer', minimum: 0 },
          quote: { type: 'string', maxLength: KEEPER_FIELD_LIMITS.quote },
          status: { enum: ['active', 'done', 'superseded'] },
        },
      },
    },
    decisions: {
      type: 'array',
      maxItems: KEEPER_FIELD_LIMITS.decisionsMax,
      items: {
        type: 'object',
        required: ['what', 'why', 'rejected', 'seqs'],
        properties: {
          what: { type: 'string', maxLength: KEEPER_FIELD_LIMITS.decisionText },
          why: { type: 'string', maxLength: KEEPER_FIELD_LIMITS.decisionText },
          rejected: { type: 'array', maxItems: KEEPER_FIELD_LIMITS.rejectedMax, items: { type: 'string' } },
          seqs: { type: 'array', maxItems: KEEPER_FIELD_LIMITS.seqsMax, items: { type: 'integer', minimum: 0 } },
          supersedes: { type: 'string' },
        },
      },
    },
    changes: {
      type: 'array',
      maxItems: KEEPER_FIELD_LIMITS.changesMax,
      items: {
        type: 'object',
        required: ['files', 'what', 'why', 'seqs'],
        properties: {
          files: { type: 'array', maxItems: KEEPER_FIELD_LIMITS.filesMax, items: { type: 'string', maxLength: KEEPER_FIELD_LIMITS.file } },
          what: { type: 'string', maxLength: KEEPER_FIELD_LIMITS.changeText },
          why: { type: 'string', maxLength: KEEPER_FIELD_LIMITS.changeText },
          commit: { type: 'string' },
          tests: { type: 'string' },
          seqs: { type: 'array', maxItems: KEEPER_FIELD_LIMITS.seqsMax, items: { type: 'integer', minimum: 0 } },
        },
      },
    },
    fixes: {
      type: 'array',
      maxItems: KEEPER_FIELD_LIMITS.fixesMax,
      items: {
        type: 'object',
        required: ['error', 'cause', 'fix', 'seqs'],
        properties: {
          error: { type: 'string', maxLength: KEEPER_FIELD_LIMITS.fixText },
          cause: { type: 'string', maxLength: KEEPER_FIELD_LIMITS.fixText },
          fix: { type: 'string', maxLength: KEEPER_FIELD_LIMITS.fixText },
          seqs: { type: 'array', maxItems: KEEPER_FIELD_LIMITS.seqsMax, items: { type: 'integer', minimum: 0 } },
        },
      },
    },
    openItems: {
      type: 'array',
      maxItems: KEEPER_FIELD_LIMITS.openItemsMax,
      items: {
        type: 'object',
        required: ['what', 'seqs'],
        properties: {
          what: { type: 'string', maxLength: KEEPER_FIELD_LIMITS.openItemText },
          seqs: { type: 'array', maxItems: KEEPER_FIELD_LIMITS.seqsMax, items: { type: 'integer', minimum: 0 } },
        },
      },
    },
    vision: {
      type: 'array',
      maxItems: KEEPER_FIELD_LIMITS.visionMax,
      items: { type: 'string', maxLength: KEEPER_FIELD_LIMITS.visionText },
    },
    memoryCandidates: {
      type: 'array',
      maxItems: KEEPER_FIELD_LIMITS.memoryCandidatesMax,
      items: {
        type: 'object',
        required: ['fact', 'category', 'seqs'],
        properties: {
          fact: { type: 'string', maxLength: KEEPER_FIELD_LIMITS.memoryText },
          category: { type: 'string', maxLength: KEEPER_FIELD_LIMITS.category },
          seqs: { type: 'array', maxItems: KEEPER_FIELD_LIMITS.seqsMax, items: { type: 'integer', minimum: 0 } },
        },
      },
    },
  },
} as const

/** An empty, schema-valid output used by the deterministic fallback. */
export function emptyKeeperOutput(fromSeq: number, toSeq: number): KeeperOutput {
  return {
    title: 'deterministic compartment',
    period: { fromSeq, toSeq },
    summary: ['deterministic fallback'],
    userDirectives: [],
    decisions: [],
    changes: [],
    fixes: [],
    openItems: [],
    vision: [],
    memoryCandidates: [],
  }
}
