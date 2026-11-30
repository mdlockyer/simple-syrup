import type { ToolCapability } from '@deepseek-chat/lib-tools'
import { IconDeepResearchOutline14 } from '@deepseek-chat/lib-ui'
import type { KeyValueStore } from '@deepseek-chat/spine/ports'
import { createElement } from 'react'
import { deepResearchMessages } from './messages.js'
import {
  DEFAULT_DEEP_RESEARCH_PARAMS,
  RESEARCH_PROFILE_ID,
  createResearchProfile,
  type DeepResearchParams,
} from './researchProfile.js'

export type { DeepResearchParams }

const DEEP_RESEARCH_TOGGLE_KEY = 'chat-demo:deep-research'

const DEEP_RESEARCH_WORKFLOW_INSTRUCTIONS = [
  'Deep Research:',
  'Deep Research is available for thorough, multi-source investigations, literature or market surveys, deep technical comparisons, and grounded reports. Keep everyday questions, quick lookups, coding help, and casual chat fast and direct without launching a full research workflow. Step into this five-step workflow when the user explicitly asks for deep research or a comprehensive report, or when answering responsibly requires gathering and cross-checking evidence across multiple primary sources:',
  '1. Orient first: clarify scope only if the request is genuinely ambiguous; never stall on obvious prompts. If the topic is unfamiliar, run one quick initial search to map the landscape. For narrow topics, use 1 to 2 tracks; for broad surveys or multi-angle comparisons, decompose into 3 to 5 non-overlapping sub-questions.',
  '2. Gather evidence across distinct angles: keep every track non-overlapping by assigning clear boundaries, time frames, and source scopes (budgeting roughly 8 to 12 tool steps per track). If parallel delegation tools are unavailable, execute the non-overlapping research tracks directly yourself.',
  '3. Keep evidence primary: verify claims against primary pages (official docs, original papers, filings, raw numbers) rather than search snippets alone. Keep exact quotes and figures, and report partial verified findings plus remaining gaps if a track hits its budget rather than looping.',
  '4. Resolve gaps and avoid straggler stalls: read findings as they arrive, move past stalled stragglers once most tracks complete, run at most one targeted follow-up pass if important gaps remain, and treat any source flagged as unverified with caution.',
  '5. Synthesize clearly: open with a 2-sentence top-line summary, ground claims with inline clickable citations, preserve exact numbers, dates, and caveats, and include a brief Unresolved section whenever credible sources conflict or data is missing.',
].join('\n\n')

export type DeepResearchSliceDeps = {
  readonly store: KeyValueStore
  readonly params?: Partial<DeepResearchParams>
}

export const createDeepResearchSlice = (deps: DeepResearchSliceDeps) => {
  const params: DeepResearchParams = { ...DEFAULT_DEEP_RESEARCH_PARAMS, ...deps.params }
  const researchProfile = createResearchProfile(params)

  let enabled = deps.store.get(DEEP_RESEARCH_TOGGLE_KEY) !== 'false'
  const listeners = new Set<() => void>()

  const isEnabled = () => enabled
  const setEnabled = (next: boolean) => {
    if (enabled === next) {
      return
    }
    enabled = next
    deps.store.set(DEEP_RESEARCH_TOGGLE_KEY, String(next))
    for (const listener of [...listeners]) {
      listener()
    }
  }
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  const capability: ToolCapability = {
    id: 'deep-research',
    toggle: {
      id: 'deep-research',
      label: deepResearchMessages.lazy('deepResearchToggleLabel'),
      icon: createElement(IconDeepResearchOutline14),
      isEnabled,
      setEnabled,
      subscribe,
    },
    declareTools: () => [],
    declareAgentProfiles: ({ enabledCapabilities }) =>
      enabledCapabilities['deep-research'] ? [researchProfile] : [],
    instructions: (_declaredNames, audience, enabledCapabilities) =>
      audience === 'reply' && enabledCapabilities?.['deep-research']
        ? DEEP_RESEARCH_WORKFLOW_INSTRUCTIONS
        : null,
    handles: () => false,
    effectOf: () => 'session',
    agentProfile: (name) => (name === RESEARCH_PROFILE_ID ? researchProfile : null),
    run: async (call) => ({
      status: 'error',
      content: `Unknown tool: ${call.name}`,
    }),
  }

  return {
    capability,
    researchProfile,
    isEnabled,
    setEnabled,
    subscribe,
    dispose: () => {
      listeners.clear()
    },
  }
}

export type DeepResearchSlice = ReturnType<typeof createDeepResearchSlice>
