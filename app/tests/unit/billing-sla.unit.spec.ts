import { describe, expect, it } from 'vitest'

import {
  MAX_SLA_CATCH_UP_PERIODS,
  describeSlaHoursChanges,
  parseSlaHoursChanges,
  slaSecondsForPeriod,
  nextSlaPeriod,
  slaChargeDescription,
  slaHoursToSeconds,
  slaPeriodForDate,
  slaPeriodLabel,
  slaPeriodsDue,
  slaPeriodStartDate,
  validateSlaHours,
  validateSlaPeriod,
} from '@/lib/billing/sla'

describe('monthly SLA periods', () => {
  it('uses the business timezone to decide which month has started', () => {
    // 00:30 on 1 March in Auckland is still 28 February in UTC.
    const instant = new Date('2027-02-28T11:30:00.000Z')
    expect(slaPeriodForDate(instant, 'Pacific/Auckland')).toBe('2027-03')
    expect(slaPeriodForDate(instant, 'UTC')).toBe('2027-02')
  })

  it('steps across a year boundary and labels periods', () => {
    expect(nextSlaPeriod('2026-12')).toBe('2027-01')
    expect(nextSlaPeriod('2027-01')).toBe('2027-02')
    expect(slaPeriodLabel('2027-03')).toBe('March 2027')
    expect(slaPeriodStartDate('2027-03')).toBe('2027-03-01')
    expect(() => nextSlaPeriod('2027-13')).toThrow()
  })

  it('lists the months still to prepare from the start or the last prepared month', () => {
    expect(slaPeriodsDue({ currentPeriod: '2027-03', startPeriod: '2027-01' })).toEqual([
      '2027-01',
      '2027-02',
      '2027-03',
    ])
    expect(
      slaPeriodsDue({
        currentPeriod: '2027-03',
        lastPreparedPeriod: '2027-02',
        startPeriod: '2027-01',
      }),
    ).toEqual(['2027-03'])
    expect(
      slaPeriodsDue({
        currentPeriod: '2027-03',
        lastPreparedPeriod: '2027-03',
        startPeriod: '2027-01',
      }),
    ).toEqual([])
    // A later start month wins over an older cursor (an SLA turned off and on again).
    expect(
      slaPeriodsDue({
        currentPeriod: '2027-06',
        lastPreparedPeriod: '2027-01',
        startPeriod: '2027-06',
      }),
    ).toEqual(['2027-06'])
    expect(slaPeriodsDue({ currentPeriod: '2027-03', startPeriod: '2027-04' })).toEqual([])
    // Only the latest months are caught up; older missed months are not charged.
    const caughtUp = slaPeriodsDue({ currentPeriod: '2030-01', startPeriod: '2020-01' })
    expect(caughtUp).toHaveLength(MAX_SLA_CATCH_UP_PERIODS)
    expect(caughtUp[0]).toBe('2029-02')
    expect(caughtUp.at(-1)).toBe('2030-01')
  })

  it('accepts minute-precise monthly hours only', () => {
    expect(slaHoursToSeconds(10)).toBe(36_000)
    expect(slaHoursToSeconds(7.5)).toBe(27_000)
    expect(slaHoursToSeconds(7.1)).toBe(25_560)
    expect(slaHoursToSeconds(0)).toBeNull()
    expect(slaHoursToSeconds(-1)).toBeNull()
    expect(slaHoursToSeconds(745)).toBeNull()
    expect(slaHoursToSeconds(1.001)).toBeNull()
    expect(slaHoursToSeconds('10')).toBeNull()
    expect(validateSlaHours(null)).toBe(true)
    expect(validateSlaHours(0)).toMatch(/hours per month/)
    expect(validateSlaPeriod('')).toBe(true)
    expect(validateSlaPeriod('2027-1')).toMatch(/YYYY-MM/)
  })

  it('describes the charge as the invoice line text', () => {
    expect(slaChargeDescription('2027-03', 36_000)).toBe('SLA – March 2027 (10 hours)')
    expect(slaChargeDescription('2027-03', 27_000)).toBe('SLA – March 2027 (7.5 hours)')
    expect(slaChargeDescription('2027-03', 3_600)).toBe('SLA – March 2027 (1 hour)')
    expect(slaChargeDescription('2027-03', 26_100)).toBe('SLA – March 2027 (7.25 hours)')
  })

  it('charges the hours of the latest scheduled change for each month', () => {
    // Venjakob: 8 hours January to March 2027, then 4 hours from April with no end.
    const venjakob = { changes: [{ fromPeriod: '2027-04', hoursPerMonth: 4 }], hoursPerMonth: 8 }
    expect(slaSecondsForPeriod({ ...venjakob, period: '2027-01' })).toBe(8 * 3_600)
    expect(slaSecondsForPeriod({ ...venjakob, period: '2027-03' })).toBe(8 * 3_600)
    expect(slaSecondsForPeriod({ ...venjakob, period: '2027-04' })).toBe(4 * 3_600)
    expect(slaSecondsForPeriod({ ...venjakob, period: '2031-11' })).toBe(4 * 3_600)

    const stopped = {
      changes: [
        { fromPeriod: '2027-07', hoursPerMonth: 0 },
        { fromPeriod: '2027-04', hoursPerMonth: 4 },
      ],
      hoursPerMonth: 8,
    }
    expect(slaSecondsForPeriod({ ...stopped, period: '2027-06' })).toBe(4 * 3_600)
    expect(slaSecondsForPeriod({ ...stopped, period: '2027-07' })).toBe(0)
    expect(slaSecondsForPeriod({ changes: null, hoursPerMonth: 8, period: '2027-01' })).toBe(28_800)
  })

  it('accepts only distinct, valid hours changes and sorts them by month', () => {
    expect(
      parseSlaHoursChanges([
        { fromPeriod: '2027-07', hoursPerMonth: 0, id: 'b' },
        { fromPeriod: '2027-04', hoursPerMonth: 4, id: 'a' },
      ]),
    ).toEqual([
      { fromPeriod: '2027-04', hoursPerMonth: 4 },
      { fromPeriod: '2027-07', hoursPerMonth: 0 },
    ])
    expect(
      parseSlaHoursChanges([
        { fromPeriod: '2027-04', hoursPerMonth: 4 },
        { fromPeriod: '2027-04', hoursPerMonth: 2 },
      ]),
    ).toBeNull()
    expect(parseSlaHoursChanges([{ fromPeriod: '2027-4', hoursPerMonth: 4 }])).toBeNull()
    expect(parseSlaHoursChanges([{ fromPeriod: '2027-04', hoursPerMonth: -1 }])).toBeNull()
    expect(parseSlaHoursChanges([{ fromPeriod: '2027-04', hoursPerMonth: null }])).toBeNull()
    expect(slaSecondsForPeriod({ changes: 'nope', hoursPerMonth: 8, period: '2027-01' })).toBeNull()
    expect(
      describeSlaHoursChanges([
        { fromPeriod: '2027-04', hoursPerMonth: 4 },
        { fromPeriod: '2027-07', hoursPerMonth: 0 },
      ]),
    ).toBe('4 hours from April 2027, then stops from July 2027')
  })
})
