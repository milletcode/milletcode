<script lang="ts">
  import { Gamepad2, Monitor, Sigma, Smartphone } from 'lucide-svelte'
  import { _ } from 'svelte-i18n'
  import { enabledKinds } from '$lib/pure/homeCatalog'
  import type { HomeFlags, HomeKind } from '$lib/pure/homeCatalog'

  interface Props {
    flags: HomeFlags
    /** corner: pinned to the top-right of a `relative` parent; inline: in the text flow */
    variant?: 'corner' | 'inline'
  }

  let { flags, variant = 'corner' }: Props = $props()

  const ICONS: Record<HomeKind, typeof Smartphone> = {
    mobile: Smartphone,
    desktop: Monitor,
    game: Gamepad2,
    math: Sigma,
  }

  const kinds = $derived(enabledKinds(flags))
  const title = $derived(kinds.map((k) => $_(`projects.homeKind${k.labelSuffix}`)).join(' · '))
</script>

{#if kinds.length > 0}
  <span class="{variant === 'corner' ? 'absolute -top-2.5 -right-1.5' : 'inline-flex'} flex items-center gap-0.5">
    {#each kinds as k (k.kind)}
      {@const Icon = ICONS[k.kind]}
      <span
        class="flex items-center justify-center w-4 h-4 {k.bg} rounded-full text-white {variant === 'corner' ? 'shadow' : ''}"
        title={$_(`projects.homeKind${k.labelSuffix}`)}
      >
        <Icon size={11} strokeWidth={2.75} aria-hidden="true" />
      </span>
    {/each}
    <span class="sr-only">{title}</span>
  </span>
{/if}
