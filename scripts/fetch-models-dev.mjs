#!/usr/bin/env node
/**
 * Fetches `https://models.dev/api.json`, prunes to supported chat providers and compact model
 * metadata, and writes `slices/providers/kernel/catalogSnapshot.ts` for zero-latency offline boot.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outFile = path.join(root, 'slices', 'providers', 'kernel', 'catalogSnapshot.ts')

const FEATURED_PROVIDER_IDS = new Set([
  'anthropic',
  'openai',
  'openrouter',
  'google',
  'deepseek',
  'xai',
  'groq',
  'mistral',
  'togetherai',
  'fireworks-ai',
])

const DEFAULT_BUDGET_TIERS = [2048, 8192, 16384, 32768]

const buildBudgetTiers = (minOpt, maxOpt, modelOutput) => {
  const min = typeof minOpt === 'number' && minOpt > 0 ? minOpt : 1024
  const fallbackMax =
    typeof modelOutput === 'number' && modelOutput > 0
      ? Math.min(32768, Math.max(min, Math.floor(modelOutput / 2)))
      : 32768
  const max = typeof maxOpt === 'number' && maxOpt >= min ? maxOpt : fallbackMax
  const tiers = []
  for (const candidate of DEFAULT_BUDGET_TIERS) {
    const clamped = Math.min(max, Math.max(min, candidate))
    if (!tiers.includes(clamped)) {
      tiers.push(clamped)
    }
  }
  return tiers.length > 0 ? tiers : [min]
}

const parseReasoningLevels = (m, modelOutput) => {
  if (!m.reasoning) {
    return undefined
  }
  const opts = Array.isArray(m.reasoning_options) ? m.reasoning_options : []
  let hasToggle = false
  let hasNoneEffort = false
  let budgetOpt = null
  const efforts = []
  for (const opt of opts) {
    if (!opt || typeof opt !== 'object') {
      continue
    }
    if (opt.type === 'toggle') {
      hasToggle = true
    } else if (opt.type === 'budget_tokens') {
      budgetOpt = opt
    } else if (opt.type === 'effort' && Array.isArray(opt.values)) {
      for (const v of opt.values) {
        if (typeof v !== 'string') {
          continue
        }
        if (v === 'none') {
          hasNoneEffort = true
        } else if (!efforts.includes(v)) {
          efforts.push(v)
        }
      }
    }
  }
  const levels = []
  if (hasNoneEffort) {
    levels.push({ kind: 'off', wire: 'none' })
  } else if (hasToggle) {
    levels.push({ kind: 'off', wire: 'toggle' })
  }
  if (efforts.length > 0) {
    for (const value of efforts) {
      levels.push({ kind: 'effort', value })
    }
  } else if (budgetOpt) {
    for (const tokens of buildBudgetTiers(budgetOpt.min, budgetOpt.max, modelOutput)) {
      levels.push({ kind: 'budget', tokens })
    }
  } else if (hasToggle || hasNoneEffort) {
    levels.push({ kind: 'on' })
  }
  return levels.length > 0 ? levels : undefined
}

const pruneModel = (m) => {
  if (!m || typeof m !== 'object' || typeof m.id !== 'string') {
    return null
  }
  if (m.status === 'deprecated') {
    return null
  }
  const outputModalities = Array.isArray(m.modalities?.output) ? m.modalities.output : ['text']
  if (!outputModalities.includes('text')) {
    return null
  }
  const inputModalities = Array.isArray(m.modalities?.input) ? m.modalities.input : ['text']
  const context =
    typeof m.limit?.context === 'number' && m.limit.context > 0 ? m.limit.context : 128_000
  const output = typeof m.limit?.output === 'number' && m.limit.output > 0 ? m.limit.output : 16_384
  const reasoningLevels = parseReasoningLevels(m, output)
  return {
    id: m.id,
    name: typeof m.name === 'string' && m.name ? m.name : m.id,
    reasoning: Boolean(m.reasoning),
    ...(reasoningLevels ? { reasoningLevels } : {}),
    toolCall: m.tool_call !== false,
    vision: inputModalities.includes('image'),
    documents: inputModalities.includes('pdf'),
    context,
    output,
    ...(typeof m.release_date === 'string' ? { releaseDate: m.release_date } : {}),
    ...(typeof m.cost?.input === 'number' && typeof m.cost?.output === 'number'
      ? {
          cost: {
            input: m.cost.input,
            output: m.cost.output,
            ...(typeof m.cost.cache_read === 'number' ? { cacheRead: m.cost.cache_read } : {}),
          },
        }
      : {}),
  }
}

const main = async () => {
  const res = await fetch('https://models.dev/api.json')
  if (!res.ok) {
    throw new Error(`models.dev returned HTTP ${res.status}`)
  }
  const raw = await res.json()
  const providers = {}

  for (const id of FEATURED_PROVIDER_IDS) {
    const entry = raw[id]
    if (!entry || typeof entry !== 'object') {
      continue
    }
    const rawModels =
      entry.models && typeof entry.models === 'object' ? Object.values(entry.models) : []
    const models = rawModels
      .map(pruneModel)
      .filter((m) => m !== null)
      .sort(
        (a, b) =>
          (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || a.name.localeCompare(b.name)
      )
    providers[id] = {
      id,
      name: typeof entry.name === 'string' ? entry.name : id,
      ...(typeof entry.api === 'string' && entry.api ? { api: entry.api } : {}),
      ...(typeof entry.npm === 'string' && entry.npm ? { npm: entry.npm } : {}),
      ...(typeof entry.doc === 'string' && entry.doc ? { doc: entry.doc } : {}),
      models,
    }
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  const header = `// Auto-generated from https://models.dev/api.json by scripts/fetch-models-dev.mjs\n// Do not edit manually; re-run \`node scripts/fetch-models-dev.mjs\` to refresh.\n\nimport type { CatalogSnapshot } from './types.js'\n\nexport const MODELS_DEV_SNAPSHOT: CatalogSnapshot = `
  fs.writeFileSync(outFile, `${header}${JSON.stringify({ providers }, null, 2)}\n`)
  const sizeKb = (fs.statSync(outFile).size / 1024).toFixed(1)
  console.log(
    `Wrote ${Object.keys(providers).length} providers to ${path.relative(root, outFile)} (${sizeKb} KB)`
  )
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
