import { createProjectsSlice } from '@simple-syrup/slice-projects'
import { memoryStore } from '@simple-syrup/test-support'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

const PROJECTS_STORAGE_KEY = 'simple-syrup:projects'

describe('slices/projects', () => {
  it('creates, persists, updates, and removes projects with normalized unique dirs', () => {
    const store = memoryStore()
    let seq = 0
    const slice = createProjectsSlice({
      store,
      newId: () => `proj-${++seq}`,
    })

    const created = slice.create({
      name: '  Simple Syrup  ',
      dirs: ['/Users/dev/app/', '/Users/dev/shared///', '/Users/dev/app', '   ', '/'],
    })
    assert.equal(created.ok, true)
    if (created.ok) {
      assert.equal(created.project.id, 'proj-1')
      assert.equal(created.project.name, 'Simple Syrup')
      assert.deepEqual(created.project.dirs, ['/Users/dev/app', '/Users/dev/shared', '/'])
    }
    assert.equal(slice.list().length, 1)
    assert.equal(slice.get('proj-1')?.name, 'Simple Syrup')

    // Rehydrates cleanly from KeyValueStore in a fresh instance.
    const reloaded = createProjectsSlice({ store })
    assert.deepEqual(reloaded.list(), slice.list())
    reloaded.dispose()

    // Updates name and reordered dirs.
    const updated = slice.update('proj-1', {
      name: 'Syrup Monorepo',
      dirs: ['/Users/dev/shared/', '/Users/dev/app'],
    })
    assert.equal(updated.ok, true)
    assert.deepEqual(slice.get('proj-1'), {
      id: 'proj-1',
      name: 'Syrup Monorepo',
      dirs: ['/Users/dev/shared', '/Users/dev/app'],
    })

    // Removes and clears storage key when empty.
    assert.equal(slice.remove('proj-1'), true)
    assert.equal(slice.remove('proj-1'), false)
    assert.deepEqual(slice.list(), [])
    assert.equal(store.get(PROJECTS_STORAGE_KEY), null)
    slice.dispose()
  })

  it('rejects empty names, empty dirs, and unknown update ids without mutating state', () => {
    const store = memoryStore()
    const slice = createProjectsSlice({ store, newId: () => 'p1' })

    assert.deepEqual(slice.create({ name: '   ', dirs: ['/tmp'] }), {
      ok: false,
      error: 'emptyName',
    })
    assert.deepEqual(slice.create({ name: 'Valid', dirs: ['   ', ''] }), {
      ok: false,
      error: 'emptyDirs',
    })
    assert.deepEqual(slice.update('missing', { name: 'Valid', dirs: ['/tmp'] }), {
      ok: false,
      error: 'notFound',
    })
    assert.deepEqual(slice.list(), [])
    slice.dispose()
  })

  it('ignores corrupt storage payloads and malformed records on startup', () => {
    const corrupt = memoryStore()
    corrupt.set(PROJECTS_STORAGE_KEY, '{not-json')
    const s1 = createProjectsSlice({ store: corrupt })
    assert.deepEqual(s1.list(), [])
    s1.dispose()

    const mixed = memoryStore()
    mixed.set(
      PROJECTS_STORAGE_KEY,
      JSON.stringify([
        { id: '', name: 'No ID', dirs: ['/a'] },
        { id: 'bad-dirs', name: 'No Dirs', dirs: [] },
        { id: 'dup', name: 'First', dirs: ['/Users/dev/one/'] },
        { id: 'dup', name: 'Duplicate ID', dirs: ['/Users/dev/two'] },
        { id: 'ok', name: 'Second', dirs: ['/Users/dev/a', '/Users/dev/a/', 123] },
      ])
    )
    const s2 = createProjectsSlice({ store: mixed })
    assert.deepEqual(s2.list(), [
      { id: 'dup', name: 'First', dirs: ['/Users/dev/one'] },
      { id: 'ok', name: 'Second', dirs: ['/Users/dev/a'] },
    ])
    s2.dispose()
  })

  it('notifies subscribers on mutations, stops after dispose, and isolates instances', () => {
    const s1 = createProjectsSlice({ store: memoryStore(), newId: () => 'p1' })
    const s2 = createProjectsSlice({ store: memoryStore(), newId: () => 'p2' })

    let notifications = 0
    const unsub = s1.subscribe(() => {
      notifications += 1
    })
    const v0 = s1.getVersion()
    s1.create({ name: 'Alpha', dirs: ['/tmp/alpha'] })
    assert.equal(notifications, 1)
    assert.equal(s1.getVersion(), v0 + 1)
    assert.deepEqual(s2.list(), [])

    unsub()
    s1.update('p1', { name: 'Alpha 2', dirs: ['/tmp/alpha'] })
    assert.equal(notifications, 1)

    let afterDispose = 0
    s1.subscribe(() => {
      afterDispose += 1
    })
    s1.dispose()
    s1.remove('p1')
    assert.equal(afterDispose, 0)
    s2.dispose()
  })
})
