/**
 * Wave 3C side-panel helpers: keeper prose sections, file navigation,
 * language mapping and size formatting. Pure functions only.
 */
import assert from 'node:assert/strict'
import {
  parseBriefSections,
  languageOf,
  joinPath,
  parentPath,
  formatSize,
} from '../src/components/sidePanel/panelHelpers.js'

const parsed = parseBriefSections([
  'GOAL',
  '- ship the side-panel wave',
  'DOCUMENTATION',
  '- docs/plan.md',
  'DECISIONS',
  '- keep the resizable split',
  'REJECTED',
  '- a flat capability list',
  'BLOCKERS',
  '- no browser binary on this host',
].join('\n'))
assert.deepEqual(parsed.goal, ['ship the side-panel wave'])
assert.deepEqual(parsed.docs, ['docs/plan.md'])
assert.deepEqual(parsed.invariants, ['keep the resizable split'])
assert.deepEqual(parsed.rejected, ['a flat capability list'])
assert.deepEqual(parsed.blockers, ['no browser binary on this host'])
assert.deepEqual(parseBriefSections(''), {})

assert.equal(joinPath('.', 'src'), 'src')
assert.equal(joinPath('src', 'greet.ts'), 'src/greet.ts')
assert.equal(joinPath('src/', 'greet.ts'), 'src/greet.ts')
assert.equal(parentPath('src/greet.ts'), 'src')
assert.equal(parentPath('src'), '.')
assert.equal(parentPath('.'), '.')

assert.equal(languageOf('greet.ts'), 'typescript')
assert.equal(languageOf('notes.md'), 'markdown')
assert.equal(languageOf('run.sh'), 'bash')
assert.equal(languageOf('LICENSE'), undefined)

assert.equal(formatSize(92), '92 B')
assert.equal(formatSize(2048), '2.0 KB')
assert.equal(formatSize(2 * 1024 * 1024), '2.0 MB')

console.log('verify-wave3c-panels: ok')
