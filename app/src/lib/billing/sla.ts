import { formatCalendarDateInTimezone } from '@/lib/domain/validation'

/**
 * Monthly SLA charges. A project with an SLA is charged its monthly hours at the project rate,
 * in advance, on the first day of each calendar month in the business timezone. Each charge is
 * a time entry marked with its `slaPeriod` (YYYY-MM), so it is invoiced, locked, released and
 * rebilled by the same export workflow as ordinary time.
 */

export const SLA_PERIOD_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/

/** A month has at most 744 hours; anything larger is a typing mistake. */
export const MAX_SLA_HOURS_PER_MONTH = 744

/** At most this many of the latest months are caught up, so an old start month cannot flood the queue. */
export const MAX_SLA_CATCH_UP_PERIODS = 12

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const

export function isValidSlaPeriod(value: unknown): value is string {
  return typeof value === 'string' && SLA_PERIOD_PATTERN.test(value)
}

export function validateSlaPeriod(value: unknown): true | string {
  return value == null || value === '' || isValidSlaPeriod(value)
    ? true
    : 'Enter a month in YYYY-MM format.'
}

/** The calendar month containing `date` in `timezone`. */
export function slaPeriodForDate(date: Date, timezone: string): string {
  return formatCalendarDateInTimezone(date, timezone).slice(0, 7)
}

export function nextSlaPeriod(period: string): string {
  const match = SLA_PERIOD_PATTERN.exec(period)
  if (!match) throw new Error('Invalid SLA period.')
  const year = Number(match[1])
  const month = Number(match[2])
  return month === 12
    ? `${String(year + 1).padStart(4, '0')}-01`
    : `${match[1]}-${String(month + 1).padStart(2, '0')}`
}

/** First day of the period, used as the charge's work date and the invoice date. */
export function slaPeriodStartDate(period: string): string {
  if (!isValidSlaPeriod(period)) throw new Error('Invalid SLA period.')
  return `${period}-01`
}

export function slaPeriodLabel(period: string): string {
  const match = SLA_PERIOD_PATTERN.exec(period)
  if (!match) throw new Error('Invalid SLA period.')
  return `${MONTH_NAMES[Number(match[2]) - 1]} ${match[1]}`
}

/**
 * The periods still to prepare: from the later of the start month and the month after the last
 * prepared one, up to and including the current month. Only the latest MAX_SLA_CATCH_UP_PERIODS
 * are returned; older missed months are not charged.
 */
export function slaPeriodsDue(input: {
  currentPeriod: string
  lastPreparedPeriod?: null | string
  startPeriod: string
}): string[] {
  if (!isValidSlaPeriod(input.currentPeriod) || !isValidSlaPeriod(input.startPeriod)) return []
  const afterLast =
    input.lastPreparedPeriod && isValidSlaPeriod(input.lastPreparedPeriod)
      ? nextSlaPeriod(input.lastPreparedPeriod)
      : input.startPeriod
  let period = afterLast > input.startPeriod ? afterLast : input.startPeriod
  const due: string[] = []
  while (period <= input.currentPeriod) {
    due.push(period)
    period = nextSlaPeriod(period)
  }
  return due.slice(-MAX_SLA_CATCH_UP_PERIODS)
}

/** Whole minutes of `hours`, or null when it is not a positive, minute-precise monthly amount. */
export function slaHoursToSeconds(hours: unknown): null | number {
  if (typeof hours !== 'number' || !Number.isFinite(hours)) return null
  if (hours <= 0 || hours > MAX_SLA_HOURS_PER_MONTH) return null
  const minutes = Math.round(hours * 60)
  if (Math.abs(hours * 60 - minutes) > 1e-6) return null
  return minutes * 60
}

export function validateSlaHours(value: unknown): true | string {
  if (value == null) return true
  return slaHoursToSeconds(value) === null
    ? `Enter the hours per month: more than 0, at most ${MAX_SLA_HOURS_PER_MONTH}, in whole minutes (for example 10 or 7.5).`
    : true
}

export function formatSlaHours(durationSeconds: number): string {
  const hours = durationSeconds / 3_600
  const text = Number.isInteger(hours) ? String(hours) : hours.toFixed(2).replace(/0$/, '')
  return `${text} ${hours === 1 ? 'hour' : 'hours'}`
}

export function slaChargeDescription(period: string, durationSeconds: number): string {
  return `SLA – ${slaPeriodLabel(period)} (${formatSlaHours(durationSeconds)})`
}

/** At most this many scheduled changes of the monthly hours per project. */
export const MAX_SLA_HOURS_CHANGES = 24

/**
 * A scheduled change of the monthly hours: from `fromPeriod` on, each month is charged
 * `hoursPerMonth` until the next change. 0 hours stops the SLA from that month.
 */
export type SlaHoursChange = { fromPeriod: string; hoursPerMonth: number }

/** Like slaHoursToSeconds, but 0 (no charge from that month) is allowed. */
export function slaChangeHoursToSeconds(hours: unknown): null | number {
  return hours === 0 ? 0 : slaHoursToSeconds(hours)
}

/** The valid changes, sorted by month; null when any change is invalid or a month repeats. */
export function parseSlaHoursChanges(value: unknown): null | SlaHoursChange[] {
  if (value == null) return []
  if (!Array.isArray(value) || value.length > MAX_SLA_HOURS_CHANGES) return null
  const changes: SlaHoursChange[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') return null
    const { fromPeriod, hoursPerMonth } = item as Record<string, unknown>
    if (!isValidSlaPeriod(fromPeriod) || slaChangeHoursToSeconds(hoursPerMonth) === null) {
      return null
    }
    changes.push({ fromPeriod, hoursPerMonth: hoursPerMonth as number })
  }
  changes.sort((left, right) => left.fromPeriod.localeCompare(right.fromPeriod))
  if (changes.some((change, index) => changes[index - 1]?.fromPeriod === change.fromPeriod)) {
    return null
  }
  return changes
}

/**
 * Seconds to charge for `period`: the latest change starting on or before it, otherwise the base
 * monthly hours. 0 means no charge that month; null means the settings are invalid.
 */
export function slaSecondsForPeriod(input: {
  changes?: unknown
  hoursPerMonth: unknown
  period: string
}): null | number {
  const changes = parseSlaHoursChanges(input.changes)
  if (changes === null) return null
  const change = changes.filter((item) => item.fromPeriod <= input.period).at(-1)
  return change
    ? slaChangeHoursToSeconds(change.hoursPerMonth)
    : slaHoursToSeconds(input.hoursPerMonth)
}

/** "4 hours from April 2027, then stops from July 2027" for the scheduled changes, in order. */
export function describeSlaHoursChanges(changes: readonly SlaHoursChange[]): string {
  return changes
    .map((change) =>
      change.hoursPerMonth === 0
        ? `stops from ${slaPeriodLabel(change.fromPeriod)}`
        : `${formatSlaHours(slaChangeHoursToSeconds(change.hoursPerMonth) ?? 0)} from ${slaPeriodLabel(change.fromPeriod)}`,
    )
    .join(', then ')
}
