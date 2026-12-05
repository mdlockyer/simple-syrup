import { withSummaryParam } from './summary.js'
import {
  TOOL_SEARCH_CAPABILITY_ID,
  TOOL_SEARCH_TOOL,
  TOOL_SEARCH_TOOL_NAME,
  createToolSearchPresenter,
  formatDeferredToolsManifest,
  getToolSearchInstructions,
  runToolSearch,
} from './toolSearch.js'
import type {
  ActivityStepEntry,
  AgentProfileSpec,
  ArchiveFragment,
  CompactionLedgerSection,
  ComposerToggleDescriptor,
  CompositionPromptNote,
  CreateToolRegistryOptions,
  DeferredToolMeta,
  ToolCallRecord,
  ToolCapability,
  ToolCaller,
  ToolDefinition,
  ToolEffect,
  ToolProgress,
  ToolRegistry,
  ToolResultRecord,
  ToolRunContext,
  ToolRunResult,
  ToolStepPresenter,
  TurnLifecycleHooks,
} from './types.js'

const matchesAudience = (
  noteAudience: CompositionPromptNote['audience'],
  audience: ToolCaller['kind']
): boolean => !noteAudience || noteAudience === 'both' || noteAudience === audience

/**
 * Composes an ordered list of sealed `ToolCapability` objects into a single `ToolRegistry`.
 * Adding or removing a capability slice requires only editing the array passed here.
 */
export const createToolRegistry = (
  capabilities: readonly ToolCapability[],
  compositionNotes: readonly CompositionPromptNote[] = [],
  impliedCapabilities: Readonly<Record<string, readonly string[]>> = {},
  options: CreateToolRegistryOptions = {}
): ToolRegistry => {
  const toolSearchPresenter = createToolSearchPresenter(options.toolSearchIcon)
  const byId = new Map<string, ToolCapability>()
  for (const cap of capabilities) {
    if (byId.has(cap.id)) {
      throw new Error(`Duplicate ToolCapability id: "${cap.id}"`)
    }
    byId.set(cap.id, cap)
  }

  const resolveEnabledCapabilities = (
    enabledCapabilities: Readonly<Record<string, boolean>>
  ): Record<string, boolean> => {
    const resolved: Record<string, boolean> = { ...enabledCapabilities }
    const queue = Object.entries(resolved)
      .filter(([, enabled]) => Boolean(enabled))
      .map(([id]) => id)
    const visited = new Set<string>(queue)
    while (queue.length > 0) {
      const current = queue.shift()
      if (!current) {
        continue
      }
      for (const implied of impliedCapabilities[current] ?? []) {
        if (!visited.has(implied)) {
          visited.add(implied)
          resolved[implied] = true
          queue.push(implied)
        }
      }
    }
    return resolved
  }

  const toggles: ComposerToggleDescriptor[] = capabilities.flatMap((cap) =>
    cap.toggle ? [cap.toggle] : []
  )

  const turnHooks: { readonly capabilityId: string; readonly hooks: TurnLifecycleHooks }[] =
    capabilities.flatMap((cap) =>
      cap.turnHooks ? [{ capabilityId: cap.id, hooks: cap.turnHooks }] : []
    )

  const ownerFor = (name: string): ToolCapability | undefined =>
    capabilities.find((cap) => cap.handles(name))

  const profileOwnerFor = (
    name: string
  ): { cap: ToolCapability; profile: AgentProfileSpec } | null => {
    for (const cap of capabilities) {
      const profile = cap.agentProfile?.(name)
      if (profile) {
        return { cap, profile }
      }
    }
    return null
  }

  const collectProfiles = (
    questionText: string,
    effectiveEnabled: Readonly<Record<string, boolean>>
  ): AgentProfileSpec[] => {
    const profiles: AgentProfileSpec[] = []
    for (const cap of capabilities) {
      if (!cap.declareAgentProfiles) {
        continue
      }
      const next = cap.declareAgentProfiles({
        questionText,
        enabledCapabilities: effectiveEnabled,
        declaredToolsSoFar: [],
        declaredProfilesSoFar: profiles,
      })
      for (const profile of next) {
        profiles.push(profile)
      }
    }
    return profiles
  }

  const declareProfiles = (turn: {
    readonly questionText: string
    readonly enabledCapabilities: Readonly<Record<string, boolean>>
  }): AgentProfileSpec[] =>
    collectProfiles(turn.questionText, resolveEnabledCapabilities(turn.enabledCapabilities))

  const declare = (turn: {
    readonly questionText: string
    readonly enabledCapabilities: Readonly<Record<string, boolean>>
    readonly deferredSupported?: boolean
  }): ToolDefinition[] => {
    const effectiveEnabled = resolveEnabledCapabilities(turn.enabledCapabilities)
    const declaredProfiles = collectProfiles(turn.questionText, effectiveEnabled)
    const deferredSupported = Boolean(turn.deferredSupported)
    const declared: ToolDefinition[] = []
    for (const cap of capabilities) {
      const tools = cap.declareTools({
        questionText: turn.questionText,
        enabledCapabilities: effectiveEnabled,
        declaredToolsSoFar: declared,
        declaredProfilesSoFar: declaredProfiles,
      })
      for (const tool of tools) {
        const withSummary = withSummaryParam(tool)
        if (!deferredSupported && withSummary.defer_loading) {
          declared.push({
            name: withSummary.name,
            description: withSummary.description,
            input_schema: withSummary.input_schema,
          })
        } else {
          declared.push(withSummary)
        }
      }
    }
    if (deferredSupported && declared.some((tool) => tool.defer_loading === true)) {
      declared.push(withSummaryParam(TOOL_SEARCH_TOOL))
    }
    return declared
  }

  const describe = (name: string, audience: ToolCaller['kind']): ToolDefinition | null => {
    if (name === TOOL_SEARCH_TOOL_NAME) {
      return withSummaryParam(TOOL_SEARCH_TOOL)
    }
    for (const cap of capabilities) {
      const explicit = cap.describe?.(name, audience)
      if (explicit) {
        return withSummaryParam(explicit)
      }
    }
    // Fallback: inspect full declaration with all capabilities enabled.
    const allEnabled: Record<string, boolean> = {}
    for (const cap of capabilities) {
      allEnabled[cap.id] = true
    }
    const found = declare({
      questionText: '',
      enabledCapabilities: allEnabled,
      deferredSupported: true,
    }).find((tool) => tool.name === name)
    return found ?? null
  }

  const deferredMetaOf = (name: string): DeferredToolMeta | null => {
    const owner = ownerFor(name)
    return owner?.deferredMeta?.(name) ?? null
  }

  const formatDeferredManifest = (declaredTools: readonly ToolDefinition[]): string | null =>
    formatDeferredToolsManifest(declaredTools, deferredMetaOf)

  const capabilityIdOf = (name: string): string | null => {
    if (name === TOOL_SEARCH_TOOL_NAME) {
      return TOOL_SEARCH_CAPABILITY_ID
    }
    return ownerFor(name)?.id ?? profileOwnerFor(name)?.cap.id ?? null
  }

  const initialProgressOf = (name: string): ToolProgress | undefined =>
    ownerFor(name)?.initialProgress?.(name)

  const effectOf = (name: string): ToolEffect => {
    if (name === TOOL_SEARCH_TOOL_NAME) {
      return 'read'
    }
    const owner = ownerFor(name)
    if (owner) {
      return owner.effectOf(name)
    }
    return profileOwnerFor(name) ? 'spawn' : 'session'
  }

  const agentProfile = (name: string): AgentProfileSpec | null =>
    profileOwnerFor(name)?.profile ?? null

  const instructions = (
    declaredNames: ReadonlySet<string>,
    audience: ToolCaller['kind'],
    enabledCapabilities?: Readonly<Record<string, boolean>>
  ): string[] => {
    const effectiveEnabled = enabledCapabilities
      ? resolveEnabledCapabilities(enabledCapabilities)
      : undefined
    const sections: string[] = []
    if (declaredNames.has(TOOL_SEARCH_TOOL_NAME)) {
      sections.push(getToolSearchInstructions(audience))
    }
    const activeIds = new Set<string>()
    for (const name of declaredNames) {
      const id = capabilityIdOf(name)
      if (id) {
        activeIds.add(id)
      }
    }
    for (const cap of capabilities) {
      const section = cap.instructions(declaredNames, audience, effectiveEnabled)
      if (section && section.trim()) {
        sections.push(section)
        if (effectiveEnabled?.[cap.id]) {
          activeIds.add(cap.id)
        }
      }
    }
    for (const note of compositionNotes) {
      if (
        matchesAudience(note.audience, audience) &&
        note.requires.every((id) => activeIds.has(id)) &&
        note.text.trim()
      ) {
        sections.push(note.text)
      }
    }
    return sections
  }

  const run = async (
    call: ToolCallRecord,
    ctx: ToolRunContext
  ): Promise<ToolRunResult & { readonly capabilityId?: string }> => {
    if (call.name === TOOL_SEARCH_TOOL_NAME) {
      let catalog = ctx.declaredTools
      if (!catalog) {
        const enabled =
          ctx.enabledCapabilities ??
          Object.fromEntries(capabilities.map((cap) => [cap.id, true] as const))
        catalog = declare({
          questionText: '',
          enabledCapabilities: enabled,
          deferredSupported: true,
        })
      }
      const result = runToolSearch({
        input: call.input,
        declaredTools: catalog,
        getMeta: deferredMetaOf,
        alreadyLoadedToolNames: ctx.alreadyLoadedToolNames,
      })
      return { ...result, capabilityId: TOOL_SEARCH_CAPABILITY_ID }
    }
    const owner = ownerFor(call.name)
    if (!owner) {
      return {
        content: `Unknown tool: ${call.name}`,
        status: 'error',
        images: [],
        durationMs: 0,
      }
    }
    const result = await owner.run(call, ctx)
    return { ...result, capabilityId: owner.id }
  }

  const presenterFor = (
    capabilityId: string | undefined,
    toolName: string
  ): ToolStepPresenter | null => {
    if (capabilityId === TOOL_SEARCH_CAPABILITY_ID || toolName === TOOL_SEARCH_TOOL_NAME) {
      return toolSearchPresenter
    }
    if (capabilityId) {
      const byExplicit = byId.get(capabilityId)?.presenter
      if (byExplicit) {
        return byExplicit
      }
    }
    return ownerFor(toolName)?.presenter ?? profileOwnerFor(toolName)?.cap.presenter ?? null
  }

  const serializeForArchive = (
    call: ToolCallRecord,
    result: ToolResultRecord | undefined
  ): readonly ArchiveFragment[] | null => {
    const owner =
      (result?.capability ? byId.get(result.capability) : undefined) ?? ownerFor(call.name)
    if (!owner?.serializeForArchive) {
      return null
    }
    return owner.serializeForArchive(call, result)
  }

  const buildCompactionLedger = (
    entriesByCapability: ReadonlyMap<string, readonly ActivityStepEntry[]>,
    statesByCapability: ReadonlyMap<string, readonly unknown[]>
  ): CompactionLedgerSection[] => {
    const sections: CompactionLedgerSection[] = []
    for (const cap of capabilities) {
      if (!cap.buildCompactionLedger) {
        continue
      }
      const entries = entriesByCapability.get(cap.id) ?? []
      const states = statesByCapability.get(cap.id) ?? []
      if (entries.length === 0 && states.length === 0) {
        continue
      }
      const section = cap.buildCompactionLedger(entries, states)
      if (section && section.lines.length > 0) {
        sections.push(section)
      }
    }
    return sections
  }

  return {
    capabilities,
    toggles,
    snapshotEnabled: () => {
      const out: Record<string, boolean> = {}
      for (const toggle of toggles) {
        out[toggle.id] = toggle.isEnabled()
      }
      return out
    },
    resolveEnabledCapabilities,
    declare,
    declareProfiles,
    instructions,
    describe,
    deferredMetaOf,
    formatDeferredManifest,
    capabilityIdOf,
    initialProgressOf,
    effectOf,
    agentProfile,
    run,
    presenterFor,
    serializeForArchive,
    buildCompactionLedger,
    turnHooks,
  }
}
