# SPEC: `slices/deep-research` (high-effort multi-pass research workflow & verified research profile)

## Purpose

Provides the **Deep Research** capability, cleanly separated from everyday Web Search
(`slices/web-research`) and general-purpose subagents (`slices/subagents`). Contributes a persistent
composer toggle (`simple-syrup:deep-research`, default `true`), standalone 5-step research workflow
guidance triggered when a prompt calls for thorough multi-source research, and the quote-verified
`'research'` `AgentProfileSpec` backed purely by stateless verification over child tool results.

## Public entrypoint

`createDeepResearchSlice({ store, params? })` returns:

| Member                                     | Meaning                                                                                                                          |
| :----------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------- |
| `capability`                               | `ToolCapability` (`id: 'deep-research'`, composer toggle, `declareAgentProfiles`, workflow `instructions`).                      |
| `researchProfile`                          | Clean-context `'research'` `AgentProfileSpec` (`finish_research`, stateless verbatim quote verification over `run.toolResults`). |
| `isEnabled()`, `setEnabled()`, `subscribe` | Instance-scoped read/write accessors for `simple-syrup:deep-research`.                                                           |
| `dispose()`                                | Clears toggle listeners.                                                                                                         |

## Behavioural invariants

1. **Persistent toggle (default `true`).** Reads/writes `simple-syrup:deep-research` (default `true`
   whenever stored value is not `'false'`). Remains enabled across completed turns until the user
   turns it off (no auto-disarm).
2. **Profile declaration.** `declareAgentProfiles` returns `[researchProfile]` iff
   `enabledCapabilities['deep-research']` is true; declares zero top-level tools of its own.
3. **Standalone workflow instructions.** `instructions` returns the on-demand 5-step research
   workflow guidance for `audience === 'reply'` iff `enabledCapabilities?.['deep-research']` is
   true, instructing the model to keep everyday questions fast and direct while entering the
   workflow for thorough investigations, with zero em dashes and zero references to sibling slice
   tool names.
4. **Stateless deterministic quote verification.** `researchProfile` runs with `context: 'clean'`,
   `finishMode: 'tool'` (`finish_research`), and `tools: ['web_search', 'web_scrape', 'read_file', 'list_files']`.
   `task` accepts non-blank `task` or `objective` and rejects blank inputs. `complete(output, run)`
   marks a cited source `'verified'` iff its non-empty verbatim quote matches (after stripping the
   `Title:`/`URL:` scrape header, stripping inline and block-level Markdown formatting, and
   normalizing whitespace, with ordered `...`/`…` spans) the scraped body content of a successful
   `web_scrape` tool result in `run.toolResults` matching that URL, and meets `minQuoteChars`
   whenever the scraped body itself is at least `minQuoteChars` long; `web_search` snippets and
   title-only echoes never verify a quote.
5. **Multi-instance isolation.** All state and listeners live inside the factory closure.

## Facts

None consumed or published.

## Tunable parameters

| Parameter       | Default | Meaning                                                |
| :-------------- | :------ | :----------------------------------------------------- |
| `maxRounds`     | `12`    | Default round limit for `'research'` profile runs.     |
| `maxToolCalls`  | `16`    | Default tool-call limit for `'research'` profile runs. |
| `minQuoteChars` | `12`    | Minimum normalized quote length for body verification. |
