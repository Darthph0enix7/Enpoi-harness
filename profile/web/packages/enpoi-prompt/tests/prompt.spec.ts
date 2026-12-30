import { describe, expect, it } from 'vitest'
import {
  compactSdkText,
  resolveConfig,
  transformPromptPresentation,
  type PromptPresentationLike,
} from '../src/index.ts'

const presentation = (): PromptPresentationLike => ({
  variables: { provider: 'cliproxyapi', model: 'gemini-4-hydrogen', chain: 'free' },
  sections: [
    {
      name: 'harness:identity',
      order: -1000,
      text: 'You are an AI agent powered by DeepSeek Harness.\nCurrent route: cliproxyapi/gemini-4-hydrogen',
    },
    {
      name: 'deployment:persona-prefix',
      order: 0,
      text: 'You are the Explorer — a codebase mapper delegated by the orchestrator.',
    },
    {
      name: 'harness:source',
      order: 10000,
      text: 'The runtime context names the DeepSeek Harness implementation checkout.',
    },
    {
      name: 'app:web-surface',
      order: 10100,
      text: 'You are interacting with the user through the DeepSeek Harness Web GUI. The browser provides no implicit DOM, route, or screenshot context. Do not start a replacement server.',
    },
    {
      name: 'tools:sdk',
      order: 5000,
      text: '## Writing code for run_code\n\n/**\n * A long JSDoc comment.\n */\ndeclare const tools: { bash: (args: { command: string }) => Promise<unknown> }',
    },
    {
      name: 'tool:bash',
      order: 1000,
      text: 'Check the [exit code: N] marker on every bash result.',
    },
  ],
})

describe('enpoi-prompt', () => {
  it('uses the configured harness name in the identity and keeps the route line', () => {
    const result = transformPromptPresentation(presentation(), resolveConfig())
    const identity = result.sections.find(section => section.name === 'harness:identity')!
    expect(identity.text).toBe('You are an AI agent powered by Enpoi Harness.\nCurrent route: cliproxyapi/gemini-4-hydrogen (chain: free)')
    expect(identity.interpolate).toBe(false)
  })

  it('removes the old harness name from every section', () => {
    const result = transformPromptPresentation(presentation(), resolveConfig())
    const all = result.sections.map(section => section.text).join('\n')
    expect(all).not.toContain('DeepSeek Harness')
    expect(all).toContain('Enpoi Harness')
  })

  it('rewrites the harness context sections with the new name', () => {
    const result = transformPromptPresentation(presentation(), resolveConfig())
    const source = result.sections.find(section => section.name === 'harness:source')!
    const web = result.sections.find(section => section.name === 'app:web-surface')!
    expect(source.text).toContain('Enpoi Harness implementation checkout')
    expect(web.text).toContain('Enpoi Harness Web GUI')
  })

  it('compacts the generated tools:sdk section by default', () => {
    const result = transformPromptPresentation(presentation(), resolveConfig())
    const sdk = result.sections.find(section => section.name === 'tools:sdk')!
    expect(sdk.text).not.toContain('A long JSDoc comment')
    expect(sdk.text).toContain('declare const tools')
    expect(sdk.text.length).toBeLessThan(presentation().sections.find(section => section.name === 'tools:sdk')!.text.length)
  })

  it('keeps JSDoc when compactSdk is false', () => {
    const result = transformPromptPresentation(presentation(), resolveConfig({ compactSdk: false }))
    const sdk = result.sections.find(section => section.name === 'tools:sdk')!
    expect(sdk.text).toContain('A long JSDoc comment')
  })

  it('names the harness in helper role personas', () => {
    const persona = (name?: string): string => transformPromptPresentation(
      presentation(),
      resolveConfig(name === undefined ? {} : { harnessName: name }),
    ).sections.find(section => section.name === 'deployment:persona-prefix')!.text
    expect(persona()).toBe('You are the Explorer — a codebase mapper delegated by the orchestrator on Enpoi Harness.')
    expect(persona('Acme Harness')).toContain('delegated by the orchestrator on Acme Harness.')
  })

  it('supports stripping sections and whole-section overrides', () => {
    const result = transformPromptPresentation(presentation(), resolveConfig({
      stripSections: ['tool:bash'],
      sectionOverrides: { 'deployment:persona-prefix': 'Custom persona.' },
    }))
    expect(result.sections.some(section => section.name === 'tool:bash')).toBe(false)
    expect(result.sections.find(section => section.name === 'deployment:persona-prefix')!.text).toBe('Custom persona.')
  })

  it('supports a custom harness name and extra replacements', () => {
    const result = transformPromptPresentation(presentation(), resolveConfig({
      harnessName: 'Acme Harness',
      replacements: [{ from: 'Explorer', to: 'Mapper' }],
    }))
    const identity = result.sections.find(section => section.name === 'harness:identity')!
    const persona = result.sections.find(section => section.name === 'deployment:persona-prefix')!
    expect(identity.text).toContain('Acme Harness')
    expect(persona.text).toContain('Mapper')
  })

  it('compactSdkText removes JSDoc blocks and keeps declarations', () => {
    const compact = compactSdkText('/**\n * doc\n */\ndeclare const x: number\n\n\n\nconst y = 1')
    expect(compact).not.toContain('doc')
    expect(compact).toContain('declare const x: number')
    expect(compact).toContain('const y = 1')
  })
})
