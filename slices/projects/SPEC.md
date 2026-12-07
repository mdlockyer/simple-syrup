# Projects Slice Specification

## Purpose

Owns user-defined **Projects** — named groups of one or more local filesystem directories — along
with their persistence and Settings editor UI. Projects are read by sibling slices through typed
read-only ports wired in `app/runtime.ts`.

## Storage Keys Owned

- `simple-syrup:projects` — JSON array of `ProjectRecord` (`{ id, name, dirs }`).

## Behavioral Invariants

1. **Valid project records:** Every persisted and returned project has a non-empty trimmed `name`
   and at least one non-empty, normalized, deduplicated directory path in `dirs`.
2. **Primary directory convention:** `dirs[0]` is the primary working directory for the project;
   additional entries (`dirs.slice(1)`) are sibling project directories.
3. **Path normalization:** Directory paths are trimmed and stripped of redundant trailing slashes
   while preserving filesystem roots (`/` and `C:\`). Duplicate paths within a project are collapsed
   preserving first-seen order.
4. **Validation without silent drops on save:** `create` and `update` return an explicit
   `ProjectMutationResult` (`{ ok: true, project }` or `{ ok: false, error }`) when `name` is empty,
   `dirs` has no valid paths, or `id` does not exist on `update`.
5. **Corrupt storage resilience:** Corrupt JSON or malformed entries in `simple-syrup:projects` are
   ignored safely on load without throwing.
6. **Reactive subscribers and cleanup:** Every mutation (`create`, `update`, `remove`) persists to
   `KeyValueStore`, increments `getVersion()`, and notifies subscribers. `dispose()` clears all
   subscribers cleanly.
7. **Factory isolation:** Zero module-level singletons; independent `createProjectsSlice` instances
   maintain completely isolated state.

## Tunable Parameters

- None.
