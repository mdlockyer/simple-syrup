# SPEC: `slices/account` (DeepSeek API key)

## Purpose

Owns the user's DeepSeek API key: where it is stored, whether it has been loaded, checking it
against the API, and the settings view for entering, testing and removing it. Every request to the
DeepSeek API (chat, uploads, speech) reads the key from here.

## Public entrypoint

`createAccountSlice({ secret, fetch, apiOrigin, params? })` returns:

| Member                                       | Meaning                                                                                        |
| :------------------------------------------- | :--------------------------------------------------------------------------------------------- |
| `getState()` / `subscribe` / `useState()`    | `{ status: 'loading' }` or `{ status: 'ready', apiKey: string \| null }`.                      |
| `getApiKey()`                                | The key, or `null` while loading or when none is saved.                                        |
| `hydrate()`                                  | Read the key from the private desktop secret slot. Never rejects.                              |
| `setApiKey(key \| null)`                     | Save (trimmed) or remove. Rejects if the secret slot cannot be written; state is unchanged.    |
| `verifyKey(key, signal?)`                    | A `KeyCheck`: `valid`, `invalid`, `unreachable` or `failed(message)`. Spends nothing.          |
| `useKeyEditor()` + `KeySettings({ editor })` | Settings view; the editor hook keeps typed input across section switches.                      |

## Behavioural invariants

1. **Private storage.** The key lives exclusively in the injected desktop `SecretSlot`, and the
   state starts `loading` until `hydrate()` settles (or `setApiKey` succeeds first).
2. **Hydration never blocks the app.** If reading the slot fails, the state becomes `ready` with
   no key. A key saved through `setApiKey` while hydrating wins over what was read.
3. **Saving.** `setApiKey` writes to `secret`, then updates state (which becomes `ready`). A blank
   key is treated as removal.
4. **Verification.** `GET {apiOrigin}/models` with `Authorization: Bearer <key>`. HTTP 401 →
   `invalid`; no response or timeout → `unreachable`; any other failure → `failed` with the
   server's message.
5. **Settings view** verifies before saving and never saves an unverified key.

## Facts

None. Consumers read the key top-down through `getApiKey()`.

## Tunable parameters

| Parameter         | Default | Meaning                  |
| :---------------- | :------ | :----------------------- |
| `verifyTimeoutMs` | `15000` | Timeout for `verifyKey`. |
