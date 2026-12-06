import type { ToolCapability } from '@simple-syrup/lib-tools'
import {
  DEFAULT_DEEP_RESEARCH_PARAMS,
  RESEARCH_PROFILE_ID,
  createResearchProfile,
  type DeepResearchParams,
} from './researchProfile.js'

export type { DeepResearchParams }

const RESEARCH_CAPABILITY_INSTRUCTIONS = [
  'Deep Research (`research` profile):',
  'The `research` subagent profile exists for thorough, multi-source investigations where a single thread would either skim search snippets or flood your context with raw pages: literature or market surveys, deep technical comparisons, due diligence, and grounded reports. Everyday questions, quick lookups, coding help, and casual chat belong in normal fast replies without fanning out.',
  'When a question genuinely benefits from cross-checking multiple primary sources, decompose it by scope: clarify genuine ambiguity first rather than guessing on an open-ended brief, then assign 1 to 2 non-overlapping tracks for narrow topics or 3 to 5 tracks for broad multi-angle investigations (roughly 8 to 12 tool steps per track, with explicit boundaries and source scopes). Each `research` subagent runs in a clean context window, scrapes primary sources directly (official docs, original papers, filings, raw data), verifies every cited quote verbatim in code before returning, and runs any Python data checks inside an isolated sandbox.',
  'Read findings as tracks finish, move past stalled stragglers once most threads report back, run at most one targeted follow-up pass if real gaps remain, and treat any source flagged as unverified with caution. Synthesize into a clear, standalone answer that opens with a 2-sentence top-line summary, grounds claims with clickable citations, keeps exact numbers, dates, and caveats intact, and notes unresolved conflicts or missing data plainly.',
].join('\n\n')

export type DeepResearchSliceDeps = {
  readonly params?: Partial<DeepResearchParams>
}

export const createDeepResearchSlice = (deps: DeepResearchSliceDeps = {}) => {
  const params: DeepResearchParams = { ...DEFAULT_DEEP_RESEARCH_PARAMS, ...deps.params }
  const researchProfile = createResearchProfile(params)

  const isAvailable = (enabledCapabilities?: Readonly<Record<string, boolean>>): boolean => {
    if (!enabledCapabilities) {
      return true
    }
    if (enabledCapabilities['deep-research'] === false) {
      return false
    }
    if ('web-research' in enabledCapabilities) {
      return Boolean(enabledCapabilities['web-research'])
    }
    return true
  }

  const capability: ToolCapability = {
    id: 'deep-research',
    declareTools: () => [],
    declareAgentProfiles: ({ enabledCapabilities }) =>
      isAvailable(enabledCapabilities) ? [researchProfile] : [],
    instructions: (declaredNames, audience, enabledCapabilities) =>
      audience === 'reply' && declaredNames.size > 0 && isAvailable(enabledCapabilities)
        ? RESEARCH_CAPABILITY_INSTRUCTIONS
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
    dispose: () => {},
  }
}

export type DeepResearchSlice = ReturnType<typeof createDeepResearchSlice>
