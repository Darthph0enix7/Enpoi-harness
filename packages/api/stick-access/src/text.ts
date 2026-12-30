/**
 * Display-text sanitization shared by cards, stick records, and access headers.
 *
 * The implementation lives in `@deepseek-ai/dsh-api-peer` so the host-wide
 * approvals page and the stick's own page apply the exact same escaping and
 * too-large rule.
 *
 * @module @deepseek-ai/dsh-api-stick-access/text
 */

export {
  MAX_APPROVAL_TEXT_CHARS,
  sanitizeApprovalText,
  sanitizeDisplayText,
  stripDisplayControls,
} from '@deepseek-ai/dsh-api-peer'
