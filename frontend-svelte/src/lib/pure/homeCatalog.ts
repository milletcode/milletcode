/**
 * Catalogue of app types offered when creating a project, keyed by the kinds of
 * project home the discovery root is marked as. Mirrors
 * `backend/src/projects/app_type.rs` — keep both in sync.
 */

export type HomeKind = 'mobile' | 'desktop' | 'game' | 'math'

export interface HomeFlags {
  is_mobile_home?: boolean
  is_desktop_home?: boolean
  is_game_home?: boolean
  is_math_home?: boolean
}

export interface HomeKindDef {
  kind: HomeKind
  flag: keyof HomeFlags
  bg: string
  /** i18n key suffix: projects.homeKind{Suffix} */
  labelSuffix: string
}

/** Fixed order; the badge lays the enabled kinds out side by side in this order. */
export const HOME_KINDS: readonly HomeKindDef[] = [
  { kind: 'mobile', flag: 'is_mobile_home', bg: 'bg-purple-600', labelSuffix: 'Mobile' },
  { kind: 'desktop', flag: 'is_desktop_home', bg: 'bg-sky-500', labelSuffix: 'Desktop' },
  { kind: 'game', flag: 'is_game_home', bg: 'bg-emerald-500', labelSuffix: 'Game' },
  { kind: 'math', flag: 'is_math_home', bg: 'bg-amber-500', labelSuffix: 'Math' },
]

export function enabledKinds(flags: HomeFlags | undefined | null): HomeKindDef[] {
  if (!flags) return []
  return HOME_KINDS.filter((k) => flags[k.flag] === true)
}

/** `free` is offered once for any of desktop / game / math — never for a mobile-only home. */
export function hasFree(flags: HomeFlags | undefined | null): boolean {
  return enabledKinds(flags).some((k) => k.kind === 'desktop' || k.kind === 'game' || k.kind === 'math')
}

export type AppTypeValue =
  | 'web'
  | 'devops'
  | 'harmonyos'
  | 'ios'
  | 'android'
  | 'macos'
  | 'cross-platform'
  | 'godot'
  | 'unity'
  | 'unreal'
  | 'katex'
  | 'mathjax'
  | 'mathjs'
  | 'free'

export type AppTypeGroup = 'base' | HomeKind | 'free'

const GROUP_LABEL_SUFFIX: Record<AppTypeGroup, string> = {
  base: 'Base',
  mobile: 'Mobile',
  desktop: 'Desktop',
  game: 'Game',
  math: 'Math',
  free: 'Free',
}

/** i18n key of a group's heading (projects.category…) */
export function groupLabelKey(group: AppTypeGroup): string {
  return `projects.category${GROUP_LABEL_SUFFIX[group]}`
}

export interface Stack {
  /** language values (as sent to the API and the skill); `null` = none */
  backend: string | null
  frontend: string | null
  style: string | null
}

export interface FrameworkDef {
  value: string
  label: string
}

export interface AppTypeDef {
  value: AppTypeValue
  /** i18n key for the button label */
  labelKey: string
  group: AppTypeGroup
  frameworks?: readonly FrameworkDef[]
  /** Recommended stack for the chosen framework (`null` when the type has none). */
  stack: (framework: string | null) => Stack
}

const stack = (backend: string | null, frontend: string | null, style: string | null): Stack => ({ backend, frontend, style })

const WEB_STACK = stack('rust', 'svelte', 'tailwindcss')
const MATH_STACK = stack('rust', 'typescript', 'tailwindcss')
const NONE: Stack = { backend: null, frontend: null, style: null }

export const APP_TYPE_DEFS: readonly AppTypeDef[] = [
  { value: 'web', labelKey: 'projects.appTypeWeb', group: 'base', stack: () => WEB_STACK },
  { value: 'devops', labelKey: 'projects.appTypeDevOps', group: 'base', stack: () => stack('golang', null, null) },
  { value: 'harmonyos', labelKey: 'projects.appTypeHarmonyOS', group: 'mobile', stack: () => stack('rust', 'arkts', 'tailwindcss') },
  { value: 'ios', labelKey: 'projects.appTypeIOS', group: 'mobile', stack: () => stack('rust', 'swift', 'tailwindcss') },
  { value: 'android', labelKey: 'projects.appTypeAndroid', group: 'mobile', stack: () => stack('java', null, null) },
  {
    value: 'macos',
    labelKey: 'projects.appTypeMacOS',
    group: 'desktop',
    frameworks: [{ value: 'swiftui', label: 'SwiftUI' }],
    stack: () => stack('rust', 'swift', null),
  },
  {
    value: 'cross-platform',
    labelKey: 'projects.appTypeCrossPlatform',
    group: 'desktop',
    frameworks: [
      { value: 'tauri', label: 'Tauri' },
      { value: 'electron', label: 'Electron' },
      { value: 'flutter', label: 'Flutter' },
    ],
    stack: (framework) => {
      if (framework === 'electron') return stack('typescript', 'typescript', 'tailwindcss')
      if (framework === 'flutter') return stack(null, 'dart', null)
      return stack('rust', 'typescript', 'tailwindcss')
    },
  },
  { value: 'godot', labelKey: 'projects.appTypeGodot', group: 'game', stack: () => stack(null, 'gdscript', null) },
  { value: 'unity', labelKey: 'projects.appTypeUnity', group: 'game', stack: () => stack('csharp', null, null) },
  { value: 'unreal', labelKey: 'projects.appTypeUnreal', group: 'game', stack: () => stack('cpp', null, null) },
  { value: 'katex', labelKey: 'projects.appTypeKaTeX', group: 'math', stack: () => MATH_STACK },
  { value: 'mathjax', labelKey: 'projects.appTypeMathJax', group: 'math', stack: () => MATH_STACK },
  { value: 'mathjs', labelKey: 'projects.appTypeMathjs', group: 'math', stack: () => MATH_STACK },
  { value: 'free', labelKey: 'projects.appTypeFree', group: 'free', stack: () => NONE },
]

export function appTypeDef(value: string): AppTypeDef | undefined {
  return APP_TYPE_DEFS.find((d) => d.value === value)
}

/** App types offered for a discovery root: base always, each enabled kind, then `free` once. */
export function appTypesFor(flags: HomeFlags | undefined | null): AppTypeDef[] {
  const enabled = new Set(enabledKinds(flags).map((k) => k.kind))
  return APP_TYPE_DEFS.filter((d) => {
    if (d.group === 'base') return true
    if (d.group === 'free') return enabled.has('desktop') || enabled.has('game') || enabled.has('math')
    return enabled.has(d.group)
  })
}

/** Consecutive groups of app types, in catalog order. */
export function appTypeGroups(flags: HomeFlags | undefined | null): { group: AppTypeGroup; types: AppTypeDef[] }[] {
  const groups: { group: AppTypeGroup; types: AppTypeDef[] }[] = []
  for (const def of appTypesFor(flags)) {
    const last = groups[groups.length - 1]
    if (last && last.group === def.group) last.types.push(def)
    else groups.push({ group: def.group, types: [def] })
  }
  return groups
}

export interface LangOption {
  label: string
  /** value sent to the API and the skill */
  value: string
}

export const BACKEND_LANGS: readonly LangOption[] = [
  { label: 'Rust', value: 'rust' },
  { label: 'Golang', value: 'golang' },
  { label: 'Python', value: 'python' },
  { label: 'Java', value: 'java' },
  { label: 'Swift', value: 'swift' },
  { label: 'TypeScript', value: 'typescript' },
  { label: 'Dart', value: 'dart' },
  { label: 'C#', value: 'csharp' },
  { label: 'C++', value: 'cpp' },
]

export const FRONTEND_LANGS: readonly LangOption[] = [
  { label: 'Svelte', value: 'svelte' },
  { label: 'React', value: 'react' },
  { label: 'Vue', value: 'vue' },
  { label: 'ArkTS', value: 'arkts' },
  { label: 'Swift', value: 'swift' },
  { label: 'TypeScript', value: 'typescript' },
  { label: 'Dart', value: 'dart' },
  { label: 'GDScript', value: 'gdscript' },
]

export const STYLES: readonly LangOption[] = [{ label: 'tailwindcss', value: 'tailwindcss' }]

/** Display label of a language as the chip lists show it (`null` for none). */
export function langLabel(options: readonly LangOption[], value: string | null): string | null {
  if (!value) return null
  return options.find((o) => o.value === value)?.label ?? value
}

const KEBAB_NAME_RE = /^[a-z][a-z0-9-]*$/
const PASCAL_NAME_RE = /^[A-Z][a-zA-Z0-9]*$/

export function usesKebabName(appType: string): boolean {
  return ['web', 'devops', 'katex', 'mathjax', 'mathjs', 'free'].includes(appType)
}

export function namePatternFor(appType: string): RegExp {
  return usesKebabName(appType) ? KEBAB_NAME_RE : PASCAL_NAME_RE
}

export function namePlaceholderFor(appType: string): string {
  return usesKebabName(appType) ? 'my-project' : 'MyProject'
}

export interface InitPromptParts {
  name: string
  appType: string
  framework?: string | null
  backend?: string | null
  frontend?: string | null
  style?: string | null
  description?: string | null
}

/** Skill invocation: positional app type, then only the parts that are set. */
export function buildInitPrompt(parts: InitPromptParts): string {
  const params: string[] = [parts.appType]
  if (parts.framework) params.push(`--framework ${parts.framework}`)
  if (parts.backend) params.push(`--backend ${parts.backend}`)
  if (parts.frontend) params.push(`--frontend ${parts.frontend}`)
  if (parts.style) params.push(`--style ${parts.style}`)
  const description = parts.description?.trim()
  if (description) params.push(`--description "${description}"`)
  return `/milletcode-project-init ${params.join(' ')} ${parts.name}`
}
