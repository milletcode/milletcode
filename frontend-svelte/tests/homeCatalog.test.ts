import { describe, expect, it } from 'vitest'
import {
  APP_TYPE_DEFS,
  BACKEND_LANGS,
  FRONTEND_LANGS,
  STYLES,
  appTypeDef,
  appTypeGroups,
  appTypesFor,
  buildInitPrompt,
  enabledKinds,
  hasFree,
  langLabel,
  namePatternFor,
  namePlaceholderFor,
  usesKebabName,
} from '../src/lib/pure/homeCatalog'
import type { HomeFlags } from '../src/lib/pure/homeCatalog'

const values = (types: readonly { value: string }[]) => types.map((t) => t.value)

describe('appTypesFor', () => {
  it('offers only the base types for a plain directory', () => {
    expect(values(appTypesFor({}))).toEqual(['web', 'devops'])
    expect(values(appTypesFor(undefined))).toEqual(['web', 'devops'])
  })

  it('keeps the mobile-only directory as today (no free)', () => {
    expect(values(appTypesFor({ is_mobile_home: true }))).toEqual([
      'web', 'devops', 'harmonyos', 'ios', 'android',
    ])
    expect(hasFree({ is_mobile_home: true })).toBe(false)
  })

  it('adds desktop types for a desktop home', () => {
    expect(values(appTypesFor({ is_desktop_home: true }))).toEqual([
      'web', 'devops', 'macos', 'cross-platform', 'free',
    ])
  })

  it('merges free into a single entry when several kinds are set', () => {
    const all: HomeFlags = { is_mobile_home: true, is_desktop_home: true, is_game_home: true, is_math_home: true }
    const list = values(appTypesFor(all))
    expect(list.filter((v) => v === 'free')).toHaveLength(1)
    expect(list).toEqual([
      'web', 'devops', 'harmonyos', 'ios', 'android', 'macos', 'cross-platform',
      'godot', 'unity', 'unreal', 'katex', 'mathjax', 'mathjs', 'free',
    ])
    expect(values(appTypesFor({ is_game_home: true, is_math_home: true }))).toEqual([
      'web', 'devops', 'godot', 'unity', 'unreal', 'katex', 'mathjax', 'mathjs', 'free',
    ])
  })

  it('groups consecutive types for the sectioned grid', () => {
    const groups = appTypeGroups({ is_desktop_home: true, is_game_home: true })
    expect(groups.map((g) => [g.group, values(g.types)])).toEqual([
      ['base', ['web', 'devops']],
      ['desktop', ['macos', 'cross-platform']],
      ['game', ['godot', 'unity', 'unreal']],
      ['free', ['free']],
    ])
    expect(appTypeGroups({})).toEqual([{ group: 'base', types: [appTypeDef('web'), appTypeDef('devops')] }])
  })
})

describe('recommended stacks', () => {
  const stackOf = (type: string, framework?: string | null) => appTypeDef(type)!.stack(framework ?? null)

  it('preserves the existing defaults', () => {
    expect(stackOf('web')).toEqual({ backend: 'rust', frontend: 'svelte', style: 'tailwindcss' })
    expect(stackOf('devops')).toEqual({ backend: 'golang', frontend: null, style: null })
    expect(stackOf('harmonyos')).toEqual({ backend: 'rust', frontend: 'arkts', style: 'tailwindcss' })
    expect(stackOf('ios')).toEqual({ backend: 'rust', frontend: 'swift', style: 'tailwindcss' })
    expect(stackOf('android')).toEqual({ backend: 'java', frontend: null, style: null })
  })

  it('follows the cross-platform framework', () => {
    expect(stackOf('cross-platform', 'tauri')).toEqual({ backend: 'rust', frontend: 'typescript', style: 'tailwindcss' })
    expect(stackOf('cross-platform', 'electron')).toEqual({ backend: 'typescript', frontend: 'typescript', style: 'tailwindcss' })
    expect(stackOf('cross-platform', 'flutter')).toEqual({ backend: null, frontend: 'dart', style: null })
    expect(values(appTypeDef('cross-platform')!.frameworks!)).toEqual(['tauri', 'electron', 'flutter'])
  })

  it('gives macOS, game and math types their stack', () => {
    expect(values(appTypeDef('macos')!.frameworks!)).toEqual(['swiftui'])
    expect(stackOf('macos', 'swiftui')).toEqual({ backend: 'rust', frontend: 'swift', style: null })
    expect(stackOf('godot')).toEqual({ backend: null, frontend: 'gdscript', style: null })
    expect(stackOf('unity')).toEqual({ backend: 'csharp', frontend: null, style: null })
    expect(stackOf('unreal')).toEqual({ backend: 'cpp', frontend: null, style: null })
    for (const t of ['katex', 'mathjax', 'mathjs']) {
      expect(stackOf(t), t).toEqual({ backend: 'rust', frontend: 'typescript', style: 'tailwindcss' })
    }
  })

  it('leaves free empty', () => {
    expect(stackOf('free')).toEqual({ backend: null, frontend: null, style: null })
    expect(appTypeDef('free')!.frameworks).toBeUndefined()
  })

  it('only recommends languages the chip lists know, with safe API values', () => {
    const backends = new Set(BACKEND_LANGS.map((o) => o.value))
    const frontends = new Set(FRONTEND_LANGS.map((o) => o.value))
    const styles = new Set(STYLES.map((o) => o.value))
    for (const d of APP_TYPE_DEFS) {
      const frameworks = d.frameworks?.map((f) => f.value) ?? [null]
      for (const fw of frameworks) {
        const s = d.stack(fw)
        if (s.backend) expect(backends.has(s.backend), `${d.value} backend ${s.backend}`).toBe(true)
        if (s.frontend) expect(frontends.has(s.frontend), `${d.value} frontend ${s.frontend}`).toBe(true)
        if (s.style) expect(styles.has(s.style), `${d.value} style ${s.style}`).toBe(true)
      }
    }
    for (const o of [...BACKEND_LANGS, ...FRONTEND_LANGS]) {
      expect(o.value, o.label).toMatch(/^[a-z]+$/)
    }
    expect(langLabel(BACKEND_LANGS, 'csharp')).toBe('C#')
    expect(langLabel(BACKEND_LANGS, 'cpp')).toBe('C++')
    expect(langLabel(BACKEND_LANGS, 'unknown')).toBe('unknown')
    expect(langLabel(BACKEND_LANGS, null)).toBeNull()
  })
})

describe('name rules', () => {
  it('uses kebab for web-like and free, Pascal for the rest', () => {
    for (const t of ['web', 'devops', 'free', 'katex', 'mathjax', 'mathjs']) {
      expect(usesKebabName(t), t).toBe(true)
      expect(namePatternFor(t).test('my-tool-2'), t).toBe(true)
      expect(namePatternFor(t).test('MyTool'), t).toBe(false)
      expect(namePlaceholderFor(t)).toBe('my-project')
    }
    for (const t of ['harmonyos', 'ios', 'android', 'macos', 'cross-platform', 'godot', 'unity', 'unreal']) {
      expect(usesKebabName(t), t).toBe(false)
      expect(namePatternFor(t).test('MyTool2'), t).toBe(true)
      expect(namePatternFor(t).test('my-tool'), t).toBe(false)
      expect(namePlaceholderFor(t)).toBe('MyProject')
    }
  })
})

describe('buildInitPrompt', () => {
  it('keeps the historical web shape', () => {
    expect(
      buildInitPrompt({ name: 'my-app', appType: 'web', backend: 'rust', frontend: 'svelte', style: 'tailwindcss', description: 'A tool' }),
    ).toBe('/milletcode-project-init web --backend rust --frontend svelte --style tailwindcss --description "A tool" my-app')
  })

  it('adds --framework after the app type and omits empty parts', () => {
    expect(buildInitPrompt({ name: 'MyApp', appType: 'cross-platform', framework: 'flutter', frontend: 'dart' })).toBe(
      '/milletcode-project-init cross-platform --framework flutter --frontend dart MyApp',
    )
    expect(buildInitPrompt({ name: 'my-free', appType: 'free', description: '   ' })).toBe(
      '/milletcode-project-init free my-free',
    )
  })
})

describe('enabledKinds (badge order)', () => {
  it('is empty for a plain directory', () => {
    expect(enabledKinds({})).toEqual([])
    expect(enabledKinds(null)).toEqual([])
  })

  it('lays the enabled kinds out in fixed order, whatever the flag order', () => {
    const all = enabledKinds({ is_math_home: true, is_game_home: true, is_mobile_home: true, is_desktop_home: true })
    expect(all.map((k) => k.kind)).toEqual(['mobile', 'desktop', 'game', 'math'])
    expect(all.map((k) => k.bg)).toEqual(['bg-purple-600', 'bg-sky-500', 'bg-emerald-500', 'bg-amber-500'])
    expect(enabledKinds({ is_math_home: true, is_game_home: true }).map((k) => k.kind)).toEqual(['game', 'math'])
    expect(enabledKinds({ is_mobile_home: true }).map((k) => k.kind)).toEqual(['mobile'])
  })
})
