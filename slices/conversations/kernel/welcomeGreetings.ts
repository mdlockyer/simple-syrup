import type { TranslationKey } from './messages.js'

export const TIMELESS_WELCOME_KEYS = [
  'welcomeGreeting01',
  'welcomeGreeting02',
  'welcomeGreeting03',
  'welcomeGreeting04',
  'welcomeGreeting05',
  'welcomeGreeting06',
  'welcomeGreeting07',
  'welcomeGreeting08',
  'welcomeGreeting09',
  'welcomeGreeting10',
  'welcomeGreeting11',
  'welcomeGreeting12',
  'welcomeGreeting13',
  'welcomeGreeting14',
  'welcomeGreeting15',
  'welcomeGreeting16',
  'welcomeGreeting17',
  'welcomeGreeting18',
  'welcomeGreeting19',
  'welcomeGreeting20',
  'welcomeGreeting21',
  'welcomeGreeting22',
  'welcomeGreeting23',
  'welcomeGreeting24',
  'welcomeGreeting25',
  'welcomeGreeting26',
  'welcomeGreeting27',
  'welcomeGreeting28',
  'welcomeGreeting29',
  'welcomeGreeting30',
  'welcomeGreeting31',
  'welcomeGreeting32',
  'welcomeGreeting33',
  'welcomeGreeting34',
  'welcomeGreeting35',
  'welcomeGreeting36',
  'welcomeGreeting37',
  'welcomeGreeting38',
  'welcomeGreeting39',
  'welcomeGreeting40',
  'welcomeGreeting41',
  'welcomeGreeting42',
  'welcomeGreeting43',
  'welcomeGreeting44',
  'welcomeGreeting45',
  'welcomeGreeting46',
  'welcomeGreeting47',
  'welcomeGreeting48',
  'welcomeGreeting49',
  'welcomeGreeting50',
  'welcomeGreeting51',
  'welcomeGreeting52',
  'welcomeGreeting53',
  'welcomeGreeting54',
  'welcomeGreeting55',
] as const satisfies readonly TranslationKey[]

export const MORNING_WELCOME_KEYS = [
  'welcomeMorning01',
  'welcomeMorning02',
  'welcomeMorning03',
  'welcomeMorning04',
  'welcomeMorning05',
  'welcomeMorning06',
  'welcomeMorning07',
  'welcomeMorning08',
] as const satisfies readonly TranslationKey[]

export const AFTERNOON_WELCOME_KEYS = [
  'welcomeAfternoon01',
  'welcomeAfternoon02',
  'welcomeAfternoon03',
  'welcomeAfternoon04',
  'welcomeAfternoon05',
  'welcomeAfternoon06',
  'welcomeAfternoon07',
] as const satisfies readonly TranslationKey[]

export const EVENING_WELCOME_KEYS = [
  'welcomeEvening01',
  'welcomeEvening02',
  'welcomeEvening03',
  'welcomeEvening04',
  'welcomeEvening05',
  'welcomeEvening06',
  'welcomeEvening07',
] as const satisfies readonly TranslationKey[]

export const LATE_NIGHT_WELCOME_KEYS = [
  'welcomeLateNight01',
  'welcomeLateNight02',
  'welcomeLateNight03',
  'welcomeLateNight04',
  'welcomeLateNight05',
  'welcomeLateNight06',
  'welcomeLateNight07',
] as const satisfies readonly TranslationKey[]

export const MONDAY_WELCOME_KEYS = [
  'welcomeMonday01',
  'welcomeMonday02',
  'welcomeMonday03',
  'welcomeMonday04',
] as const satisfies readonly TranslationKey[]

export const FRIDAY_WELCOME_KEYS = [
  'welcomeFriday01',
  'welcomeFriday02',
  'welcomeFriday03',
  'welcomeFriday04',
] as const satisfies readonly TranslationKey[]

export const WEEKEND_WELCOME_KEYS = [
  'welcomeWeekend01',
  'welcomeWeekend02',
  'welcomeWeekend03',
  'welcomeWeekend04',
] as const satisfies readonly TranslationKey[]

export const MONTH_START_WELCOME_KEYS = [
  'welcomeMonthStart01',
  'welcomeMonthStart02',
] as const satisfies readonly TranslationKey[]

export const MONTH_END_WELCOME_KEYS = [
  'welcomeMonthEnd01',
  'welcomeMonthEnd02',
] as const satisfies readonly TranslationKey[]

export const NEW_YEAR_WELCOME_KEYS = [
  'welcomeNewYear01',
  'welcomeNewYear02',
] as const satisfies readonly TranslationKey[]

export const WELCOME_GREETING_KEYS = [
  ...TIMELESS_WELCOME_KEYS,
  ...MORNING_WELCOME_KEYS,
  ...AFTERNOON_WELCOME_KEYS,
  ...EVENING_WELCOME_KEYS,
  ...LATE_NIGHT_WELCOME_KEYS,
  ...MONDAY_WELCOME_KEYS,
  ...FRIDAY_WELCOME_KEYS,
  ...WEEKEND_WELCOME_KEYS,
  ...MONTH_START_WELCOME_KEYS,
  ...MONTH_END_WELCOME_KEYS,
  ...NEW_YEAR_WELCOME_KEYS,
] as const

export type WelcomeGreetingKey = (typeof WELCOME_GREETING_KEYS)[number]

const ALL_WELCOME_KEY_SET: ReadonlySet<string> = new Set(WELCOME_GREETING_KEYS)
const TIMELESS_WELCOME_KEY_SET: ReadonlySet<string> = new Set(TIMELESS_WELCOME_KEYS)

/** Target share of contextual (time/date) greetings when the previous greeting was timeless. */
export const WELCOME_CONTEXTUAL_CHANCE = 0.3

/** Number of recently shown greetings avoided before repeating. */
export const WELCOME_HISTORY_LIMIT = 24

export const isWelcomeGreetingKey = (value: unknown): value is WelcomeGreetingKey =>
  typeof value === 'string' && ALL_WELCOME_KEY_SET.has(value)

export const isContextualGreetingKey = (key: WelcomeGreetingKey): boolean =>
  !TIMELESS_WELCOME_KEY_SET.has(key)

/** Returns every time-of-day, day-of-week, and calendar greeting eligible for `now`. */
export const eligibleContextualGreetings = (now: Date): WelcomeGreetingKey[] => {
  const keys: WelcomeGreetingKey[] = []
  const hour = now.getHours()
  if (hour >= 5 && hour < 12) {
    keys.push(...MORNING_WELCOME_KEYS)
  } else if (hour >= 12 && hour < 18) {
    keys.push(...AFTERNOON_WELCOME_KEYS)
  } else if (hour >= 18 && hour < 23) {
    keys.push(...EVENING_WELCOME_KEYS)
  } else {
    keys.push(...LATE_NIGHT_WELCOME_KEYS)
  }

  const day = now.getDay()
  if (day === 1) {
    keys.push(...MONDAY_WELCOME_KEYS)
  } else if (day === 5) {
    keys.push(...FRIDAY_WELCOME_KEYS)
  } else if (day === 0 || day === 6) {
    keys.push(...WEEKEND_WELCOME_KEYS)
  }

  const month = now.getMonth()
  const date = now.getDate()
  const daysInMonth = new Date(now.getFullYear(), month + 1, 0).getDate()
  if ((month === 11 && date >= 29) || (month === 0 && date <= 3)) {
    keys.push(...NEW_YEAR_WELCOME_KEYS)
  }
  if (date <= 3) {
    keys.push(...MONTH_START_WELCOME_KEYS)
  }
  if (date >= daysInMonth - 2) {
    keys.push(...MONTH_END_WELCOME_KEYS)
  }

  return keys
}

const pickFrom = (keys: readonly WelcomeGreetingKey[], rng: () => number): WelcomeGreetingKey => {
  const index = Math.min(keys.length - 1, Math.max(0, Math.floor(rng() * keys.length)))
  return keys[index] ?? TIMELESS_WELCOME_KEYS[0]
}

/** The app's own line, shown the first time the new-chat screen appears (right after setup). */
export const FIRST_WELCOME_KEY: WelcomeGreetingKey = 'welcomeGreeting06'

/**
 * Picks the next welcome greeting for `now`, blending ~30% eligible time/date prompts with ~70%
 * timeless prompts, never placing two contextual prompts back-to-back, and avoiding recently shown
 * entries. With no history yet, it is always the app's own first line.
 */
export const pickWelcomeGreeting = (
  now: Date,
  recentKeys: readonly WelcomeGreetingKey[],
  rng: () => number = Math.random
): WelcomeGreetingKey => {
  if (recentKeys.length === 0) {
    return FIRST_WELCOME_KEY
  }
  const recentSet = new Set<WelcomeGreetingKey>(recentKeys)
  const lastKey = recentKeys[recentKeys.length - 1]
  const lastWasContextual = lastKey !== undefined && isContextualGreetingKey(lastKey)

  if (!lastWasContextual && rng() < WELCOME_CONTEXTUAL_CHANCE) {
    const freshContextual = eligibleContextualGreetings(now).filter((key) => !recentSet.has(key))
    if (freshContextual.length > 0) {
      return pickFrom(freshContextual, rng)
    }
  }

  const freshTimeless = TIMELESS_WELCOME_KEYS.filter((key) => !recentSet.has(key))
  if (freshTimeless.length > 0) {
    return pickFrom(freshTimeless, rng)
  }

  const fallback = TIMELESS_WELCOME_KEYS.filter((key) => key !== lastKey)
  return pickFrom(fallback.length > 0 ? fallback : TIMELESS_WELCOME_KEYS, rng)
}

export const appendWelcomeHistory = (
  recentKeys: readonly WelcomeGreetingKey[],
  picked: WelcomeGreetingKey
): WelcomeGreetingKey[] => [...recentKeys, picked].slice(-WELCOME_HISTORY_LIMIT)

export const parseWelcomeHistory = (raw: string | null): WelcomeGreetingKey[] => {
  if (!raw) {
    return []
  }
  return raw.split(',').filter(isWelcomeGreetingKey).slice(-WELCOME_HISTORY_LIMIT)
}

export const serializeWelcomeHistory = (recentKeys: readonly WelcomeGreetingKey[]): string =>
  recentKeys.slice(-WELCOME_HISTORY_LIMIT).join(',')
