import 'server-only'

import { TIME_ENTRY_SLA_CHARGE_CONTEXT } from '@/collections/TimeEntries'
import { DEFAULT_TIMEZONE, isRecord, isValidIanaTimezone } from '@/lib/domain/validation'
import type { AppSession } from '@/lib/member-app/session'
import { withPayloadTransaction } from '@/lib/payload/withTransaction'

import { getBillingEligibility } from './eligibility'
import { durationToQuantityScaled, quantityRateAmountScaled } from './math'
import {
  type BillingReservationResult,
  confirmBillingPreview,
  createBillingPreview,
} from './reservation'
import { normalizeBillingFilter } from './selection'
import {
  isValidSlaPeriod,
  slaChargeDescription,
  slaHoursToSeconds,
  slaPeriodForDate,
  slaPeriodsDue,
  slaSecondsForPeriod,
  slaPeriodStartDate,
} from './sla'
import { type PreparedSlaCharge, sendSlaChargesReadyEmail } from './sla-ready-email'

import type { BillingSelection, BlockedBillingEntry, EligibleBillingEntry } from './contracts'
import type { Payload, PayloadRequest } from 'payload'

export type SlaPreparationResult = {
  created: number
  currentPeriod: string
  /** Projects whose due charges could not be prepared (for example, an archived customer). */
  failedProjectIDs: string[]
}

export async function slaBusinessTimezone(payload: Payload, req?: PayloadRequest): Promise<string> {
  const settings = await payload.findGlobal({
    slug: 'business-settings',
    depth: 0,
    overrideAccess: true,
    req,
  })
  const timezone = isRecord(settings) ? settings.defaultTimezone : null
  return isValidIanaTimezone(timezone) ? timezone : DEFAULT_TIMEZONE
}

const prepareProject = async (
  payload: Payload,
  projectID: string,
  currentPeriod: string,
  timezone: string,
  owner: NonNullable<PayloadRequest['user']>,
): Promise<PreparedSlaCharge[]> =>
  withPayloadTransaction(
    payload,
    async (req) => {
      // Re-read inside the transaction: the cursor update below conflicts with any concurrent
      // run for the same project, so each month is prepared once.
      const project = await payload.findByID({
        collection: 'projects',
        depth: 0,
        id: projectID,
        overrideAccess: true,
        req,
      })
      if (project.slaEnabled !== true || project.status !== 'active') return []
      if (slaHoursToSeconds(project.slaHoursPerMonth) === null || !project.slaStartPeriod) return []
      const periods = slaPeriodsDue({
        currentPeriod,
        lastPreparedPeriod: project.slaLastPreparedPeriod,
        startPeriod: project.slaStartPeriod,
      })
      const lastPeriod = periods.at(-1)
      if (!lastPeriod) return []

      const created: PreparedSlaCharge[] = []
      for (const period of periods) {
        const durationSeconds = slaSecondsForPeriod({
          changes: project.slaHoursChanges,
          hoursPerMonth: project.slaHoursPerMonth,
          period,
        })
        if (durationSeconds === null) {
          throw new Error(`Project ${project.code} has invalid SLA hours changes.`)
        }
        // A 0-hour month (the SLA was stopped by a scheduled change) is passed over.
        if (durationSeconds === 0) continue
        const existing = await payload.count({
          collection: 'time-entries',
          overrideAccess: true,
          req,
          where: {
            and: [{ project: { equals: project.id } }, { slaPeriod: { equals: period } }],
          },
        })
        if (existing.totalDocs > 0) continue
        await payload.create({
          collection: 'time-entries',
          context: { [TIME_ENTRY_SLA_CHARGE_CONTEXT]: true },
          data: {
            billable: true,
            description: slaChargeDescription(period, durationSeconds),
            durationSeconds,
            inputMode: 'duration',
            owner: owner.id,
            project: project.id,
            slaPeriod: period,
            timezone,
            workDate: slaPeriodStartDate(period),
          } as never,
          depth: 0,
          overrideAccess: true,
          req,
        })
        created.push({
          amountScaled: quantityRateAmountScaled(
            durationToQuantityScaled(durationSeconds),
            project.hourlyRateScaled,
          ),
          currency: project.currency,
          durationSeconds,
          period,
          projectCode: project.code,
          projectName: project.name,
        })
      }
      await payload.update({
        collection: 'projects',
        data: { slaLastPreparedPeriod: lastPeriod },
        depth: 0,
        id: project.id,
        overrideAccess: true,
        req,
      })
      return created
    },
    { user: owner },
  )

export type SlaProjectSummary = {
  code: string
  currency: string
  customerName: string
  hourlyRateScaled: number
  id: string
  lastPreparedPeriod: null | string
  name: string
  startPeriod: null | string
}

export type SlaBillingOverview = {
  /** Unbilled monthly charges, ready (eligible) or needing a fix first (blocked). */
  blocked: BlockedBillingEntry[]
  currentPeriod: string
  eligible: EligibleBillingEntry[]
  /** SLA projects whose current month is not prepared, after a preparation attempt. */
  notPrepared: SlaProjectSummary[]
  projects: SlaProjectSummary[]
}

const MAX_LISTED_SLA_CHARGES = 200

/** The billing page's SLA section. Prepares any due charges first, so the list is current. */
export async function getSlaBillingOverview(session: AppSession): Promise<SlaBillingOverview> {
  let currentPeriod: string
  try {
    currentPeriod = (await prepareDueSlaCharges(session.payload)).currentPeriod
  } catch (error) {
    session.payload.logger.warn({ err: error, msg: 'Monthly SLA charges could not be prepared.' })
    currentPeriod = slaPeriodForDate(new Date(), await slaBusinessTimezone(session.payload))
  }
  const projectResult = await session.payload.find({
    collection: 'projects',
    depth: 1,
    overrideAccess: true,
    pagination: false,
    req: session.req,
    sort: 'code',
    where: { and: [{ slaEnabled: { equals: true } }, { status: { equals: 'active' } }] },
  })
  const projects: SlaProjectSummary[] = projectResult.docs.map((project) => ({
    code: project.code,
    currency: project.currency,
    customerName: typeof project.customer === 'object' ? project.customer.name : '',
    hourlyRateScaled: project.hourlyRateScaled,
    id: String(project.id),
    lastPreparedPeriod: project.slaLastPreparedPeriod ?? null,
    name: project.name,
    startPeriod: project.slaStartPeriod ?? null,
  }))
  const charges = await session.payload.find({
    collection: 'time-entries',
    depth: 0,
    limit: MAX_LISTED_SLA_CHARGES,
    overrideAccess: true,
    req: session.req,
    sort: ['workDate', 'id'],
    where: {
      and: [{ slaPeriod: { not_equals: null } }, { billingStatus: { equals: 'unbilled' } }],
    },
  })
  const entryIDs = charges.docs.map((entry) => String(entry.id))
  const eligibility =
    entryIDs.length > 0
      ? await getBillingEligibility(session, { timezone: session.user.timezone }, { entryIDs })
      : { blocked: [], eligible: [] }
  return {
    blocked: eligibility.blocked,
    currentPeriod,
    eligible: eligibility.eligible,
    notPrepared: projects.filter(
      (project) =>
        project.startPeriod !== null &&
        project.startPeriod <= currentPeriod &&
        (project.lastPreparedPeriod ?? '') < currentPeriod,
    ),
    projects,
  }
}

const unbilledSlaCharge = async (session: AppSession, entryID: string) => {
  const entry = await session.payload.findByID({
    collection: 'time-entries',
    depth: 0,
    id: entryID,
    overrideAccess: true,
    req: session.req,
  })
  if (!isValidSlaPeriod(entry.slaPeriod) || entry.billingStatus !== 'unbilled') {
    throw new Error('This SLA charge has already been invoiced or is not an SLA charge.')
  }
  return { ...entry, slaPeriod: entry.slaPeriod }
}

/**
 * One click from the billing page: the charge becomes its own draft invoice in Xero, dated the
 * first day of its month, through the same preview checks and export saga as any other billing.
 */
export async function createSlaInvoice(
  session: AppSession,
  entryID: string,
): Promise<BillingReservationResult> {
  const entry = await unbilledSlaCharge(session, entryID)
  const settings = await session.payload.findGlobal({
    slug: 'billing-settings',
    depth: 0,
    overrideAccess: true,
    req: session.req,
  })
  const invoiceDate = slaPeriodStartDate(entry.slaPeriod)
  const selection: BillingSelection = {
    excludedEntryIDs: [],
    explicitEntryIDs: [String(entry.id)],
    filter: normalizeBillingFilter({ timezone: session.user.timezone }),
    type: 'explicit',
  }
  const preview = await createBillingPreview(session, { invoiceDate, selection })
  return confirmBillingPreview(session, {
    batchReference: preview.batchReference,
    checksum: preview.checksum,
    invoiceDate,
    requestedMode: settings.xeroExportMode === 'wait-for-result' ? 'wait-for-result' : 'background',
    selection,
  })
}

/** Deleting an unbilled charge skips that month; the project's cursor keeps it from returning. */
export async function skipSlaCharge(session: AppSession, entryID: string): Promise<void> {
  const entry = await unbilledSlaCharge(session, entryID)
  await session.payload.delete({
    collection: 'time-entries',
    id: entry.id,
    overrideAccess: false,
    req: session.req,
  })
}

/**
 * Prepares every due monthly SLA charge: for each active project with an SLA, one charge per
 * month from its first month (or the month after the last one prepared) to the current month in
 * the business timezone. Safe to run often and concurrently; it only writes when a month is due.
 */
export async function prepareDueSlaCharges(
  payload: Payload,
  options: { now?: Date } = {},
): Promise<SlaPreparationResult> {
  const timezone = await slaBusinessTimezone(payload)
  const currentPeriod = slaPeriodForDate(options.now ?? new Date(), timezone)
  const result: SlaPreparationResult = { created: 0, currentPeriod, failedProjectIDs: [] }
  const projects = await payload.find({
    collection: 'projects',
    depth: 0,
    overrideAccess: true,
    pagination: false,
    where: {
      and: [
        { slaEnabled: { equals: true } },
        { status: { equals: 'active' } },
        { slaStartPeriod: { less_than_equal: currentPeriod } },
        {
          or: [
            { slaLastPreparedPeriod: { equals: null } },
            { slaLastPreparedPeriod: { less_than: currentPeriod } },
          ],
        },
      ],
    },
  })
  if (projects.docs.length === 0) return result

  const users = await payload.find({
    collection: 'users',
    depth: 0,
    limit: 1,
    overrideAccess: true,
    sort: 'createdAt',
  })
  const owner = users.docs[0]
  if (!owner) return result

  const created: PreparedSlaCharge[] = []
  for (const project of projects.docs) {
    try {
      created.push(
        ...(await prepareProject(
          payload,
          String(project.id),
          currentPeriod,
          timezone,
          owner as NonNullable<PayloadRequest['user']>,
        )),
      )
    } catch (error) {
      result.failedProjectIDs.push(String(project.id))
      payload.logger.warn({
        err: error,
        msg: `The monthly SLA charge for project ${project.code} could not be prepared.`,
        projectID: String(project.id),
      })
    }
  }
  result.created = created.length
  await sendSlaChargesReadyEmail(payload, created)
  return result
}
