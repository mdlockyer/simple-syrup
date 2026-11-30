import type { ToolEffect } from '@deepseek-chat/lib-tools'
import type { McpApprovalPolicy, McpToolAnnotations } from './types.js'

const SENSITIVE_FIELD_PATTERN =
  /(?:password|passwd|secret|api_?key|access_?token|private_?key|credit_?card|ssn|cvv)/i

export type ApprovalEvaluation = {
  readonly decision: 'allow' | 'ask'
  readonly allowSessionGrant: boolean
}

export type FormattedApprovalArgument = {
  readonly key: string
  readonly value: string
}

export const isReadOnlyTool = (annotations?: McpToolAnnotations): boolean =>
  annotations?.readOnlyHint === true

/**
 * Evaluates whether a tool call may run automatically or must pause for user approval.
 * - `'allow-all'`: runs automatically.
 * - `'ask-always'`: always pauses with no per-chat caching (honoring "every time" strictly).
 * - `'ask-changes'` (default): runs `readOnlyHint: true` tools and session-granted tools
 *   automatically; pauses all other tools with per-chat grant available.
 */
export const evaluateToolApproval = (params: {
  readonly policy: McpApprovalPolicy
  readonly annotations?: McpToolAnnotations
  readonly grantedForSession: boolean
}): ApprovalEvaluation => {
  if (params.policy === 'allow-all') {
    return { decision: 'allow', allowSessionGrant: false }
  }
  if (params.policy === 'ask-always') {
    return { decision: 'ask', allowSessionGrant: false }
  }
  if (isReadOnlyTool(params.annotations) || params.grantedForSession) {
    return { decision: 'allow', allowSessionGrant: false }
  }
  return { decision: 'ask', allowSessionGrant: true }
}

/**
 * Formats tool call arguments for direct human reading in the approval dock.
 * String values render unescaped (preserving real quotes and newlines) instead of raw JSON.
 */
export const formatApprovalArguments = (
  args: Readonly<Record<string, unknown>>
): FormattedApprovalArgument[] => {
  const rows: FormattedApprovalArgument[] = []
  for (const [key, raw] of Object.entries(args)) {
    if (raw === undefined) {
      continue
    }
    let value: string
    if (typeof raw === 'string') {
      value = raw.length === 0 ? '""' : raw
    } else if (typeof raw === 'number' || typeof raw === 'boolean' || raw === null) {
      value = String(raw)
    } else {
      try {
        value = JSON.stringify(raw, null, 2)
      } catch {
        value = String(raw)
      }
    }
    rows.push({ key, value })
  }
  return rows
}

/**
 * Classifies an MCP tool's scheduling and subagent-attenuation effect.
 * Only read-only tools that do not require interactive approval classify as `'read'`,
 * ensuring read-only subagents never trigger UI confirmations or mutate external state.
 */
export const classifyMcpToolEffect = (params: {
  readonly policy: McpApprovalPolicy
  readonly annotations?: McpToolAnnotations
}): ToolEffect => {
  const readOnly = isReadOnlyTool(params.annotations)
  if (readOnly && params.policy !== 'ask-always') {
    return 'read'
  }
  if (params.policy === 'allow-all') {
    return 'session'
  }
  return 'interactive'
}

export type ElicitationFieldSchema = {
  readonly name: string
  readonly type: 'string' | 'number' | 'integer' | 'boolean' | 'array'
  readonly title: string
  readonly description?: string
  readonly required: boolean
  readonly format?: 'email' | 'uri' | 'date' | 'date-time'
  readonly enumOptions?: readonly { readonly value: string; readonly label: string }[]
  readonly defaultValue?: unknown
  readonly minLength?: number
  readonly maxLength?: number
  readonly minimum?: number
  readonly maximum?: number
  readonly suspiciousSecret: boolean
}

const parseEnumOptions = (
  prop: Record<string, unknown>
): { readonly value: string; readonly label: string }[] | undefined => {
  if (Array.isArray(prop.oneOf)) {
    const out: { readonly value: string; readonly label: string }[] = []
    for (const item of prop.oneOf) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as { const?: unknown }).const === 'string'
      ) {
        const rec = item as { const: string; title?: unknown }
        out.push({
          value: rec.const,
          label: typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : rec.const,
        })
      }
    }
    if (out.length > 0) {
      return out
    }
  }
  if (Array.isArray(prop.enum)) {
    const names = Array.isArray(prop.enumNames) ? prop.enumNames : []
    const out: { readonly value: string; readonly label: string }[] = []
    for (let i = 0; i < prop.enum.length; i += 1) {
      const val = prop.enum[i]
      if (typeof val === 'string') {
        const customLabel = typeof names[i] === 'string' && names[i].trim() ? names[i].trim() : val
        out.push({ value: val, label: customLabel })
      }
    }
    if (out.length > 0) {
      return out
    }
  }
  return undefined
}

/** Extracts MCP Form-Mode elicitation fields from a flat JSON Schema object. */
export const parseElicitationSchema = (
  schema: Record<string, unknown>
): ElicitationFieldSchema[] => {
  const props =
    schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : {}
  const requiredSet = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((item): item is string => typeof item === 'string')
      : []
  )
  const fields: ElicitationFieldSchema[] = []
  for (const [name, rawProp] of Object.entries(props)) {
    if (!rawProp || typeof rawProp !== 'object' || Array.isArray(rawProp)) {
      continue
    }
    const prop = rawProp as Record<string, unknown>
    const rawType = typeof prop.type === 'string' ? prop.type : 'string'
    const type: ElicitationFieldSchema['type'] =
      rawType === 'number' || rawType === 'integer' || rawType === 'boolean' || rawType === 'array'
        ? rawType
        : 'string'
    const title = typeof prop.title === 'string' && prop.title.trim() ? prop.title.trim() : name
    const description =
      typeof prop.description === 'string' && prop.description.trim()
        ? prop.description.trim()
        : undefined
    const itemsObj =
      type === 'array' && prop.items && typeof prop.items === 'object' && !Array.isArray(prop.items)
        ? (prop.items as Record<string, unknown>)
        : null
    const enumOptions = itemsObj ? parseEnumOptions(itemsObj) : parseEnumOptions(prop)
    const fmt =
      prop.format === 'email' ||
      prop.format === 'uri' ||
      prop.format === 'date' ||
      prop.format === 'date-time'
        ? prop.format
        : undefined
    fields.push({
      name,
      type,
      title,
      ...(description ? { description } : {}),
      required: requiredSet.has(name),
      ...(fmt ? { format: fmt } : {}),
      ...(enumOptions ? { enumOptions } : {}),
      ...(prop.default !== undefined ? { defaultValue: prop.default } : {}),
      ...(typeof prop.minLength === 'number' ? { minLength: prop.minLength } : {}),
      ...(typeof prop.maxLength === 'number' ? { maxLength: prop.maxLength } : {}),
      ...(typeof prop.minimum === 'number' ? { minimum: prop.minimum } : {}),
      ...(typeof prop.maximum === 'number' ? { maximum: prop.maximum } : {}),
      suspiciousSecret: SENSITIVE_FIELD_PATTERN.test(name) || SENSITIVE_FIELD_PATTERN.test(title),
    })
  }
  return fields
}

export type ElicitationValidationResult =
  | { readonly ok: true; readonly content: Record<string, unknown> }
  | { readonly ok: false; readonly errors: Readonly<Record<string, string>> }

/** Validates Form-Mode elicitation inputs on submit and converts numeric/boolean values cleanly. */
export const validateElicitationValues = (
  fields: readonly ElicitationFieldSchema[],
  rawValues: Readonly<Record<string, unknown>>
): ElicitationValidationResult => {
  const errors: Record<string, string> = {}
  const content: Record<string, unknown> = {}

  for (const field of fields) {
    const raw = rawValues[field.name]
    if (field.type === 'boolean') {
      if (typeof raw === 'boolean') {
        content[field.name] = raw
      } else if (field.required) {
        errors[field.name] = `Choose a value for ${field.title}`
      }
      continue
    }
    if (field.type === 'array') {
      const list = Array.isArray(raw)
        ? raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : []
      if (field.required && list.length === 0) {
        errors[field.name] = `Select at least one option for ${field.title}`
      } else if (list.length > 0) {
        content[field.name] = list
      }
      continue
    }
    if (field.type === 'number' || field.type === 'integer') {
      const str = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : ''
      if (!str) {
        if (field.required) {
          errors[field.name] = `Enter a number for ${field.title}`
        }
        continue
      }
      const num = Number(str)
      if (!Number.isFinite(num) || (field.type === 'integer' && !Number.isInteger(num))) {
        errors[field.name] =
          field.type === 'integer'
            ? `Enter a whole number for ${field.title}`
            : `Enter a valid number for ${field.title}`
        continue
      }
      if (field.minimum !== undefined && num < field.minimum) {
        errors[field.name] = `Enter ${field.minimum} or higher for ${field.title}`
        continue
      }
      if (field.maximum !== undefined && num > field.maximum) {
        errors[field.name] = `Enter ${field.maximum} or lower for ${field.title}`
        continue
      }
      content[field.name] = num
      continue
    }
    const text = typeof raw === 'string' ? raw.trim() : ''
    if (!text) {
      if (field.required) {
        errors[field.name] = `Enter ${field.title}`
      }
      continue
    }
    if (field.minLength !== undefined && text.length < field.minLength) {
      errors[field.name] = `Enter at least ${field.minLength} characters for ${field.title}`
      continue
    }
    if (field.maxLength !== undefined && text.length > field.maxLength) {
      errors[field.name] = `Keep ${field.title} under ${field.maxLength} characters`
      continue
    }
    if (field.format === 'email' && !/^[^@\s]+@[^@\s]+$/.test(text)) {
      errors[field.name] = `Enter an email address containing @ for ${field.title}`
      continue
    }
    if (field.format === 'uri') {
      try {
        new URL(text)
      } catch {
        errors[field.name] = `Enter a full web address starting with https:// for ${field.title}`
        continue
      }
    }
    content[field.name] = text
  }

  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, content }
}
