import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { SecretSlot } from '@simple-syrup/spine/ports'
import { memorySecretSlot } from '@simple-syrup/test-support'
import { createAccountSlice, type AccountDeps } from '@simple-syrup/slice-account'

/** Desktop secret slot double: holds one value, can be told to fail. */
const fakeSecret = (initial: string | null = null) => {
  let value = initial
  const saves: (string | null)[] = []
  let failSave = false
  let failLoad = false
  let gate: Promise<void> = Promise.resolve()
  const slot: SecretSlot = {
    load: async () => {
      const read = value
      await gate
      if (failLoad) {
        throw new Error('keychain busy')
      }
      return read
    },
    save: async (next) => {
      if (failSave) {
        throw new Error('keychain locked')
      }
      saves.push(next)
      value = next
    },
  }
  return {
    slot,
    saves,
    value: () => value,
    failSaves: () => {
      failSave = true
    },
    failLoads: () => {
      failLoad = true
    },
    holdLoad: () => {
      let release: () => void = () => undefined
      gate = new Promise<void>((resolve) => {
        release = resolve
      })
      return release
    },
  }
}

const deps = (overrides: Partial<AccountDeps> = {}): AccountDeps => ({
  secret: memorySecretSlot(),
  fetch: async () => new Response('{}'),
  apiOrigin: 'https://api.test',
  ...overrides,
})

describe('account: private desktop secret storage', () => {
  it('is loading, with no key, until hydrated', async () => {
    const secret = fakeSecret('  sk-desk  ')
    const account = createAccountSlice(deps({ secret: secret.slot }))

    assert.deepEqual(account.getState(), { status: 'loading' })
    assert.equal(account.getApiKey(), null)

    await account.hydrate()
    assert.deepEqual(account.getState(), { status: 'ready', apiKey: 'sk-desk' })
    assert.equal(account.getApiKey(), 'sk-desk')
  })

  it('treats a blank stored key as none', async () => {
    const account = createAccountSlice(deps({ secret: memorySecretSlot('   ') }))
    await account.hydrate()
    assert.equal(account.getApiKey(), null)
  })

  it('saves, trims, removes, and notifies subscribers on change', async () => {
    const secret = fakeSecret(null)
    const account = createAccountSlice(deps({ secret: secret.slot }))
    const seen: unknown[] = []
    account.subscribe(() => seen.push(account.getState()))

    await account.setApiKey(' sk-new ')
    assert.equal(secret.value(), 'sk-new')
    assert.equal(account.getApiKey(), 'sk-new')

    await account.setApiKey('  ')
    assert.equal(secret.value(), null)
    assert.equal(account.getApiKey(), null)

    assert.deepEqual(seen, [
      { status: 'ready', apiKey: 'sk-new' },
      { status: 'ready', apiKey: null },
    ])
  })

  it('becomes ready without a key when reading the slot fails', async () => {
    const secret = fakeSecret('sk-stored')
    secret.failLoads()
    const account = createAccountSlice(deps({ secret: secret.slot }))

    await account.hydrate()
    assert.deepEqual(account.getState(), { status: 'ready', apiKey: null })
    assert.equal(secret.value(), 'sk-stored')
  })

  it('rejects and keeps the old state when the slot cannot be written', async () => {
    const secret = fakeSecret('sk-old')
    const account = createAccountSlice(deps({ secret: secret.slot }))
    await account.hydrate()
    secret.failSaves()

    await assert.rejects(() => account.setApiKey('sk-new'), /keychain locked/)
    assert.equal(account.getApiKey(), 'sk-old')
  })

  it('lets a key saved during hydration win over the one being read', async () => {
    const secret = fakeSecret('sk-read')
    const release = secret.holdLoad()
    const account = createAccountSlice(deps({ secret: secret.slot }))

    const hydrating = account.hydrate()
    await account.setApiKey('sk-typed')
    release()
    await hydrating

    assert.equal(account.getApiKey(), 'sk-typed')
  })
})

describe('account: key verification', () => {
  const verifying = (respond: () => Response | Promise<Response>, timeoutMs?: number) => {
    const calls: { url: string; init: RequestInit }[] = []
    const account = createAccountSlice(
      deps({
        fetch: async (url, init) => {
          calls.push({ url, init })
          return respond()
        },
        ...(timeoutMs ? { params: { verifyTimeoutMs: timeoutMs } } : {}),
      })
    )
    return { account, calls }
  }

  it('checks GET /models with the trimmed key as a Bearer token', async () => {
    const { account, calls } = verifying(() => new Response('{"data":[]}'))

    assert.deepEqual(await account.verifyKey('  sk-x  '), { kind: 'valid' })
    assert.equal(calls[0]?.url, 'https://api.test/models')
    assert.equal(calls[0]?.init.method, 'GET')
    assert.equal(new Headers(calls[0]?.init.headers).get('Authorization'), 'Bearer sk-x')
  })

  it('maps 401 to invalid and other HTTP errors to failed with the server message', async () => {
    const invalid = verifying(
      () => new Response('{"error":{"message":"bad key"}}', { status: 401 })
    )
    const failed = verifying(
      () => new Response('{"error":{"message":"service paused"}}', { status: 503 })
    )
    const plain = verifying(() => new Response('gateway down', { status: 502 }))

    assert.deepEqual(await invalid.account.verifyKey('k'), { kind: 'invalid' })
    assert.deepEqual(await failed.account.verifyKey('k'), {
      kind: 'failed',
      message: 'service paused',
    })
    assert.deepEqual(await plain.account.verifyKey('k'), {
      kind: 'failed',
      message: 'gateway down',
    })
  })

  it('maps no response and a timeout to unreachable', async () => {
    const offline = verifying(() => {
      throw new TypeError('Failed to fetch')
    })
    const hanging = createAccountSlice(
      deps({
        fetch: (_url, init) =>
          new Promise((_resolve, reject) =>
            init.signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError'))
            )
          ),
        params: { verifyTimeoutMs: 5 },
      })
    )

    assert.deepEqual(await offline.account.verifyKey('k'), { kind: 'unreachable' })
    assert.deepEqual(await hanging.verifyKey('k'), { kind: 'unreachable' })
  })

  it('propagates caller abort from verifyKey instead of classifying it as unreachable', async () => {
    const controller = new AbortController()
    const account = createAccountSlice(
      deps({
        fetch: (_url, init) =>
          new Promise((_resolve, reject) =>
            init.signal?.addEventListener('abort', () =>
              reject(new DOMException('Aborted', 'AbortError'))
            )
          ),
      })
    )
    const pending = account.verifyKey('k', controller.signal)
    controller.abort()
    await assert.rejects(
      () => pending,
      (err: unknown) => err instanceof DOMException && err.name === 'AbortError'
    )
  })
})

it('account: dispose detaches all subscribers', async () => {
  const account = createAccountSlice(deps())
  let notifications = 0
  account.subscribe(() => {
    notifications += 1
  })
  await account.setApiKey('sk-1')
  assert.equal(notifications, 1)

  account.dispose()
  await account.setApiKey('sk-2')
  assert.equal(notifications, 1, 'subscribers must not fire after dispose()')
})
