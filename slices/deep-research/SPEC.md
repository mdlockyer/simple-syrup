# SPEC: `slices/deep-research` (multi-source research capability & verified research profile)

## Purpose

Provides the **Deep Research** (`research`) subagent profile, cleanly separated from everyday Web
Search (`slices/web-research`) and general-purpose subagents (`slices/subagents`). Instead of a
sticky composer mode toggle or keyword trigger, it contributes human-voiced Layer-2 guidance
explaining when and why to delegate thorough multi-source investigations, plus the quote-verified,
always-sandboxed `'research'` `AgentProfileSpec` backed purely by stateless verification over child
tool results.

## Public entrypoint

`createDeepResearchSlice({ params? })` returns:

| Member            | Meaning                                                                                                                     |
| :---------------- | :-------------------------------------------------------------------------------------------------------------------------- |
| `capability`      | Toggle-less `ToolCapability` (`id: 'deep-research'`, `declareAgentProfiles`, natural-framing `instructions`).               |
| `researchProfile` | Clean-context, always-sandboxed `'research'` `AgentProfileSpec` (`finish_research`, stateless verbatim quote verification). |
| `dispose()`       | No-op teardown (stateless factory).                                                                                         |

## Behavioural invariants

1. **No sticky mode toggle.** `capability.toggle` is `undefined`. The `'research'` profile and its
   instructions are automatically available whenever `web-research` is enabled (and suppressed when
   `enabledCapabilities['web-research']` is `false` or `enabledCapabilities['deep-research']` is
   `false`).
2. **Profile declaration.** `declareAgentProfiles` returns `[researchProfile]` when available;
   declares zero top-level tools of its own.
3. **Human-voiced capability instructions.** `instructions` returns concise guidance for
   `audience === 'reply'` when tools are declared and the capability is available, explaining why
   the `research` profile exists and what multi-source investigations warrant it (zero keyword
   triggers, zero em dashes, zero references to sibling slice tool names).
4. **Always-sandboxed execution & stateless quote verification.** `researchProfile` runs with
   `context: 'clean'`, `sandboxed: true` (always inside the OS sandbox even when global Sandbox is
   off), `finishMode: 'tool'` (`finish_research`), and
   `tools: ['web_search', 'web_scrape', 'read_file', 'list_files', 'python']`. `task` accepts
   non-blank `task` or `objective` and rejects blank inputs. `complete(output, run)` marks a cited
   source `'verified'` iff its non-empty verbatim quote matches (after stripping the `Title:`/`URL:`
   scrape header, stripping inline and block-level Markdown formatting, and normalizing whitespace,
   with ordered `...`/`…` spans) the scraped body content of a successful `web_scrape` tool result
   in `run.toolResults` matching that URL, and meets `minQuoteChars` whenever the scraped body
   itself is at least `minQuoteChars` long; `web_search` snippets and title-only echoes never verify
   a quote.
5. **Multi-instance isolation.** All parameters live inside the factory closure.

## Facts

None consumed or published.

## Tunable parameters

| Parameter       | Default | Meaning                                                |
| :-------------- | :------ | :----------------------------------------------------- |
| `maxRounds`     | `12`    | Default round limit for `'research'` profile runs.     |
| `maxToolCalls`  | `16`    | Default tool-call limit for `'research'` profile runs. |
| `minQuoteChars` | `12`    | Minimum normalized quote length for body verification. |
