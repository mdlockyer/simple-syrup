export const PYTHON_TOOL_NAME = 'python'

/** Model-visible client tool definition (client tools carry no `type` field). */
export type PythonToolDefinition = {
  readonly name: typeof PYTHON_TOOL_NAME
  readonly description: string
  readonly input_schema: {
    readonly type: 'object'
    readonly required: readonly ['code']
    readonly properties: {
      readonly code: { readonly type: 'string'; readonly description: string }
    }
  }
}

const PYTHON_DESCRIPTION =
  'Run Python code in a persistent sandboxed Python 3 REPL on the local machine. Variables, imports, and functions persist across calls; returns stdout/stderr, trailing expression repr, traceback, and any images/files.'

export const PYTHON_INSTRUCTIONS: string = [
  'Python (`python`):',
  'You have a persistent, sandboxed local Python 3 REPL: variables, imports, and functions stay alive across calls in this conversation, and top-level `await` works. By design, the sandbox has no network access, no shell/subprocess execution, and no access to the user’s filesystem outside its per-session scratch directory and a read-only `uploads/` folder (which mounts conversation files automatically; check `os.listdir("uploads")`).',
  'Any matplotlib figure or object passed to `show(img, ...)` (PIL image, numpy array, image bytes, file path, or figure) is shown to the user and attached back to you right after the tool result (up to 6 images per call, downscaled to 1024 px; convert OpenCV BGR arrays to RGB first; older images may be dropped in later turns to keep requests compact, so call `show()` again if needed).',
  'To give the user a generated file (CSV, PNG, PDF, etc.), write it to disk and call Python’s `present_file(path, name=None, mime_type=None)`. It appears as a downloadable card in chat (at most 10 files of 50 MB each per call). Put independent calculation steps in one call.',
].join('\n')

export const PYTHON_TOOL: PythonToolDefinition = {
  name: PYTHON_TOOL_NAME,
  description: PYTHON_DESCRIPTION,
  input_schema: {
    type: 'object',
    required: ['code'],
    properties: { code: { type: 'string', description: 'Python code to run.' } },
  },
}
