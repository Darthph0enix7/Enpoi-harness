/**
 * Backwards-compatible re-export of the shared key legend and `?` overlay.
 *
 * The implementation moved to `components/keyHints.tsx` so side panels,
 * editors and dialogs can share exactly the same footer / overlay / declaration
 * mechanism the Host settings screens use. Existing settings imports keep
 * working through this module.
 *
 * @module screens/settingsKeys
 */
export {
  fitKeyHintList,
  fitKeyHints,
  KeyHintBar,
  KeyHelpOverlay,
  GLOBAL_KEY_HINTS,
  MORE_HINTS,
  type FittedHints,
  type KeyHint,
} from '../components/keyHints.js'
