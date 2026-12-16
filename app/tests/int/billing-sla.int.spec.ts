// @vitest-environment node

import {
  createLocalReq,
  getPayload,
  registerFirstUserOperation,
  type Payload,
  type PayloadRequest,
} from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { TIME_ENTRY_SLA_CHARGE_CONTEXT } from '@/collections/TimeEntries'
import { getBillingEligibility } from '@/lib/billing/eligibility'
import {
  createSlaInvoice,
  getSlaBillingOverview,
  prepareDueSlaCharges,
  skipSlaCharge,
} from '@/lib/billing/sla-charges'
import type { PreparedSlaCharge } from '@/lib/billing/sla-ready-email'
import { listMyTimeEntries } from '@/lib/member-app/data'
import type { AppSession } from '@/lib/member-app/session'
import {
  confirmProjectRateRecalculation,
  previewProjectRateRecalculation,
} from '@/lib/projects/rate-recalculation'
import config from '@/payload.config'

// Records each "SLA invoice ready" email the preparation runs would send (vi.mock is hoisted).
const readyEmails = vi.hoisted(() => [] as PreparedSlaCharge[][])
vi.mock('@/lib/billing/sla-ready-email', () => ({
  sendSlaChargesReadyEmail: async (_payload: unknown, charges: PreparedSlaCharge[]) => {
    if (charges.length > 0) readyEmails.push([...charges])
    return charges.length > 0
  },
}))

const PASSWORD = 'sla-integration-password!'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ITEM_ID = '44444444-4444-4444-8444-444444444444'
// 00:30 on 1 March 2027 in Auckland (the business timezone); still February in UTC.
const MARCH_START = new Date('2027-02-28T11:30:00.000Z')

let payload: Payload
let ownerSession: AppSession
let ownerReq: PayloadRequest
let projectID: string
let customerID: string

const clear = async () => {
  for (const slug of [
    'payload-jobs',
    'audit-events',
    'release-actions',
    'xero-attempts',
    'invoice-export-entries',
    'invoice-exports',
    'export-batches',
    'xero-reference-data',
    'xero-connections',
    'time-entries',
    'projects',
    'customers',
    'users',
  ]) {
    await payload.db.collections[slug]?.deleteMany({})
    await payload.db.versions[slug]?.deleteMany({})
  }
  await payload.db.connection.db?.collection('application_bootstrap_locks').deleteMany({})
}

const slaCharges = async () =>
  (
    await payload.find({
      collection: 'time-entries',
      depth: 0,
      overrideAccess: true,
      pagination: false,
      sort: 'workDate',
      where: { and: [{ project: { equals: projectID } }, { slaPeriod: { not_equals: null } }] },
    })
  ).docs

describe.sequential('monthly SLA charges', () => {
  beforeAll(async () => {
    payload = await getPayload({ config })
    await clear()
    const bootstrapped = await registerFirstUserOperation({
      collection: payload.collections.users,
      data: {
        displayName: 'SLA Owner',
        email: 'sla-owner@example.test',
        password: PASSWORD,
        timezone: 'Pacific/Auckland',
      } as never,
      req: await createLocalReq({}, payload),
    })
    const owner = bootstrapped.user
    if (!owner) throw new Error('Owner bootstrap failed.')
    ownerReq = await createLocalReq({ user: owner as never }, payload)
    ownerSession = { payload, req: ownerReq, user: owner as never }

    await payload.create({
      collection: 'xero-connections',
      data: {
        connectionId: '11111111-1111-4111-8111-111111111111',
        grantedScopes: [
          'offline_access',
          'accounting.invoices',
          'accounting.contacts',
          'accounting.settings.read',
        ],
        initiatedBy: owner.id,
        singletonKey: 'business-accounting',
        status: 'connected',
        tenantId: TENANT_ID,
        tenantName: 'SLA Demo Company',
        tenantType: 'ORGANISATION',
        tokenVersion: 1,
      },
      overrideAccess: true,
      req: ownerReq,
    })
    const fetchedAt = new Date().toISOString()
    for (const reference of [
      { code: '200', name: 'Sales', resourceType: 'account', xeroId: 'account-200' },
      {
        code: 'OUTPUT2',
        metadata: { canApplyToRevenue: true, effectiveRate: 15 },
        name: 'GST on Income',
        resourceType: 'tax-rate',
        xeroId: 'OUTPUT2',
      },
      { code: 'NZD', name: 'New Zealand Dollar', resourceType: 'currency', xeroId: 'NZD' },
      {
        code: 'SLA',
        metadata: { isSold: true },
        name: 'Support agreement',
        resourceType: 'item',
        xeroId: ITEM_ID,
      },
      {
        code: 'CreateDraftInvoice',
        name: 'CreateDraftInvoice',
        resourceType: 'organisation-action',
        xeroId: 'CreateDraftInvoice',
      },
    ] as const) {
      await payload.create({
        collection: 'xero-reference-data',
        data: { ...reference, fetchedAt, sourceTenantId: TENANT_ID, status: 'active' },
        overrideAccess: true,
        req: ownerReq,
      })
    }
    await payload.updateGlobal({
      slug: 'billing-settings',
      data: {
        acceptingNewExports: true,
        defaultRevenueAccountCode: '200',
        defaultTaxType: 'OUTPUT2',
        invoiceLineDescriptionTemplate: '{{workDate}} · {{projectCode}} · {{description}}',
        processingEnabled: false,
        waitForResultEnabled: false,
        xeroExportMode: 'background',
      },
      overrideAccess: true,
      req: ownerReq,
    })
    await payload.updateGlobal({
      slug: 'business-settings',
      data: { defaultTimezone: 'Pacific/Auckland' },
      overrideAccess: true,
      req: ownerReq,
    })
    const customer = await payload.create({
      collection: 'customers',
      data: {
        currency: 'NZD',
        invoiceReferenceCode: 'SLACO',
        invoiceReferenceStartNumber: 1,
        name: 'SLA Customer',
        status: 'active',
        xeroContactId: '33333333-3333-4333-8333-333333333333',
        xeroContactNameSnapshot: 'SLA Customer',
        xeroLastValidatedAt: new Date().toISOString(),
        xeroLinkedAt: new Date().toISOString(),
        xeroLinkedBy: owner.id,
        xeroMappingStatus: 'active',
      },
      overrideAccess: true,
      req: ownerReq,
    })
    customerID = String(customer.id)
    const project = await payload.create({
      collection: 'projects',
      data: {
        billableByDefault: true,
        code: 'SUPPORT',
        currency: 'NZD',
        customer: customer.id,
        hourlyRateScaled: 1_500_000,
        name: 'Support SLA',
        status: 'active',
        xeroItemId: ITEM_ID,
      },
      overrideAccess: true,
      req: ownerReq,
    })
    projectID = String(project.id)
  }, 60_000)

  afterAll(async () => {
    if (!payload) return
    await clear()
    await payload.destroy()
  })

  it('needs the monthly hours before an SLA can be switched on', async () => {
    await expect(
      payload.update({
        collection: 'projects',
        data: { slaEnabled: true },
        id: projectID,
        overrideAccess: true,
        req: ownerReq,
      }),
    ).rejects.toThrow(/slaHoursPerMonth/)
  })

  it('prepares each month once, from the first month to the current one', async () => {
    await payload.update({
      collection: 'projects',
      data: { slaEnabled: true, slaHoursPerMonth: 10, slaStartPeriod: '2027-01' },
      id: projectID,
      overrideAccess: true,
      req: ownerReq,
    })

    // Still February in Auckland: January and February only.
    const february = await prepareDueSlaCharges(payload, {
      now: new Date('2027-02-28T10:00:00.000Z'),
    })
    expect(february).toMatchObject({ created: 2, currentPeriod: '2027-02', failedProjectIDs: [] })

    const [first, second] = await Promise.all([
      prepareDueSlaCharges(payload, { now: MARCH_START }),
      prepareDueSlaCharges(payload, { now: MARCH_START }),
    ])
    expect(first.created + second.created).toBe(1)
    expect((await prepareDueSlaCharges(payload, { now: MARCH_START })).created).toBe(0)

    // One email per run that created charges; each charge is announced exactly once.
    expect(readyEmails).toEqual([
      [
        expect.objectContaining({ durationSeconds: 36_000, period: '2027-01' }),
        expect.objectContaining({ period: '2027-02' }),
      ],
      [
        {
          amountScaled: 15_000_000,
          currency: 'NZD',
          durationSeconds: 36_000,
          period: '2027-03',
          projectCode: expect.any(String),
          projectName: expect.any(String),
        },
      ],
    ])

    const charges = await slaCharges()
    expect(charges.map((entry) => entry.slaPeriod)).toEqual(['2027-01', '2027-02', '2027-03'])
    expect(charges[2]).toMatchObject({
      billable: true,
      billingStatus: 'unbilled',
      description: 'SLA – March 2027 (10 hours)',
      durationSeconds: 36_000,
      rateSnapshotScaled: 1_500_000,
      workDate: '2027-03-01',
    })
    const project = await payload.findByID({
      collection: 'projects',
      id: projectID,
      overrideAccess: true,
    })
    expect(project.slaLastPreparedPeriod).toBe('2027-03')
  })

  it('refuses a second charge for the same month and charges made outside the SLA job', async () => {
    const data = {
      description: 'Duplicate',
      durationSeconds: 36_000,
      inputMode: 'duration',
      owner: ownerSession.user.id,
      project: projectID,
      slaPeriod: '2027-03',
      timezone: 'Pacific/Auckland',
      workDate: '2027-03-01',
    } as never
    // Local API context sticks to the request it is given, so each call gets a fresh one.
    await expect(
      payload.create({
        collection: 'time-entries',
        context: { [TIME_ENTRY_SLA_CHARGE_CONTEXT]: true },
        data,
        overrideAccess: true,
        req: await createLocalReq({ user: ownerSession.user as never }, payload),
      }),
    ).rejects.toThrow(/invalid: project/)
    await expect(
      payload.create({
        collection: 'time-entries',
        data: { ...(data as object), slaPeriod: '2027-04' } as never,
        overrideAccess: true,
        req: await createLocalReq({ user: ownerSession.user as never }, payload),
      }),
    ).rejects.toThrow(/invalid: slaPeriod/)
  })

  it('keeps SLA charges off the time screens and locks them against edits', async () => {
    const worked = await payload.create({
      collection: 'time-entries',
      data: {
        description: 'Fixed the mail server',
        enteredHours: 2,
        enteredMinutes: 0,
        inputMode: 'duration',
        project: projectID,
        timezone: 'Pacific/Auckland',
        workDate: '2027-03-02',
      } as never,
      overrideAccess: false,
      req: ownerReq,
    })
    const list = await listMyTimeEntries(ownerSession, 1, {
      anchorDate: '2027-03-02',
      billingStatus: 'all',
      view: 'all',
    })
    expect(list.entries.map((entry) => String(entry.id))).toEqual([String(worked.id)])
    expect(list.summary.durationSeconds).toBe(7_200)

    const [january] = await slaCharges()
    await expect(
      payload.update({
        collection: 'time-entries',
        data: { description: 'Changed' },
        id: january!.id,
        overrideAccess: false,
        req: ownerReq,
      }),
    ).rejects.toThrow()

    // Worked time on the SLA project is billed separately, like any other time.
    const eligibility = await getBillingEligibility(ownerSession, { timezone: 'Pacific/Auckland' })
    expect(eligibility.eligible.map((entry) => entry.entryID)).toContain(String(worked.id))
  })

  it('creates the SLA invoice in one step, dated the first of its month', async () => {
    const overview = await getSlaBillingOverview(ownerSession)
    const february = overview.eligible.find((entry) => entry.slaPeriod === '2027-02')
    expect(overview.blocked).toEqual([])
    expect(february).toBeDefined()

    const result = await createSlaInvoice(ownerSession, february!.entryID)
    expect(result.exportIDs).toHaveLength(1)
    const invoiceExport = await payload.findByID({
      collection: 'invoice-exports',
      id: result.exportIDs[0]!,
      overrideAccess: true,
      showHiddenFields: true,
    })
    expect(invoiceExport.entryCount).toBe(1)
    expect(invoiceExport.subtotalScaled).toBe(15_000_000)
    expect(invoiceExport.requestPayload).toMatchObject({
      Date: '2027-02-01',
      LineItems: [
        {
          Description: '2027-02-01 · SUPPORT · SLA – February 2027 (10 hours)',
          ItemCode: 'SLA',
          Quantity: 10,
          UnitAmount: 150,
        },
      ],
      Status: 'DRAFT',
    })
    const charge = await payload.findByID({
      collection: 'time-entries',
      id: february!.entryID,
      overrideAccess: true,
    })
    expect(charge.billingStatus).toBe('reserved')
    await expect(createSlaInvoice(ownerSession, february!.entryID)).rejects.toThrow(
      /already been invoiced/,
    )
  })

  it('recalculates the rate of unbilled SLA charges with the project rate', async () => {
    await payload.update({
      collection: 'projects',
      data: { confirmUnbilledImpact: true, hourlyRateScaled: 1_600_000 },
      id: projectID,
      overrideAccess: true,
      req: ownerReq,
    })
    const preview = await previewProjectRateRecalculation(ownerSession, projectID)
    await confirmProjectRateRecalculation(ownerSession, {
      confirmation: 'RECALCULATE',
      expectedHash: preview.hash,
      projectID,
      reason: '',
    })
    const charges = await slaCharges()
    const byPeriod = new Map(charges.map((entry) => [entry.slaPeriod, entry]))
    // January and March are unbilled; February is reserved by its invoice and keeps its snapshot.
    expect(byPeriod.get('2027-01')).toMatchObject({
      durationSeconds: 36_000,
      rateSnapshotScaled: 1_600_000,
    })
    expect(byPeriod.get('2027-03')).toMatchObject({ rateSnapshotScaled: 1_600_000 })
    expect(byPeriod.get('2027-02')).toMatchObject({ rateSnapshotScaled: 1_500_000 })
  })

  it('skips a month for good when its unbilled charge is deleted', async () => {
    const january = (await slaCharges()).find((entry) => entry.slaPeriod === '2027-01')!
    await skipSlaCharge(ownerSession, String(january.id))
    expect((await prepareDueSlaCharges(payload, { now: MARCH_START })).created).toBe(0)
    expect((await slaCharges()).map((entry) => entry.slaPeriod)).toEqual(['2027-02', '2027-03'])
  })

  it('does not prepare months for a project whose SLA is off', async () => {
    await payload.update({
      collection: 'projects',
      data: { slaEnabled: false },
      id: projectID,
      overrideAccess: true,
      req: ownerReq,
    })
    const april = new Date('2027-04-01T00:00:00.000Z')
    expect((await prepareDueSlaCharges(payload, { now: april })).created).toBe(0)

    // Switching it back on from April prepares April only, not the months it was off.
    await payload.update({
      collection: 'projects',
      data: { slaEnabled: true, slaStartPeriod: '2027-04' },
      id: projectID,
      overrideAccess: true,
      req: ownerReq,
    })
    expect((await prepareDueSlaCharges(payload, { now: april })).created).toBe(1)
  })

  it('follows scheduled hours changes: 8 h for three months, then 4 h with no end', async () => {
    const project = await payload.create({
      collection: 'projects',
      data: {
        code: 'VENJAKOB',
        currency: 'NZD',
        customer: customerID,
        hourlyRateScaled: 1_500_000,
        name: 'Venjakob SLA',
        slaEnabled: true,
        slaHoursChanges: [{ fromPeriod: '2027-04', hoursPerMonth: 4 }],
        slaHoursPerMonth: 8,
        slaStartPeriod: '2027-01',
        status: 'active',
        xeroItemId: ITEM_ID,
      },
      overrideAccess: true,
      req: ownerReq,
    })
    await expect(
      payload.update({
        collection: 'projects',
        data: {
          slaHoursChanges: [
            { fromPeriod: '2027-05', hoursPerMonth: 4 },
            { fromPeriod: '2027-05', hoursPerMonth: 2 },
          ],
        },
        id: project.id,
        overrideAccess: true,
        req: ownerReq,
      }),
    ).rejects.toThrow(/slaHoursChanges/)

    const june = new Date('2027-06-01T00:00:00.000Z')
    expect((await prepareDueSlaCharges(payload, { now: june })).failedProjectIDs).toEqual([])
    const charges = (
      await payload.find({
        collection: 'time-entries',
        depth: 0,
        overrideAccess: true,
        pagination: false,
        sort: 'workDate',
        where: { project: { equals: project.id } },
      })
    ).docs
    expect(charges.map((entry) => [entry.slaPeriod, entry.durationSeconds])).toEqual([
      ['2027-01', 28_800],
      ['2027-02', 28_800],
      ['2027-03', 28_800],
      ['2027-04', 14_400],
      ['2027-05', 14_400],
      ['2027-06', 14_400],
    ])
    expect(charges[3]?.description).toBe('SLA – April 2027 (4 hours)')

    // A 0-hour change stops the SLA from that month without failing the run.
    await payload.update({
      collection: 'projects',
      data: {
        slaHoursChanges: [
          { fromPeriod: '2027-04', hoursPerMonth: 4 },
          { fromPeriod: '2027-07', hoursPerMonth: 0 },
        ],
      },
      id: project.id,
      overrideAccess: true,
      req: ownerReq,
    })
    const august = await prepareDueSlaCharges(payload, {
      now: new Date('2027-08-01T00:00:00.000Z'),
    })
    expect(august.failedProjectIDs).toEqual([])
    expect(
      await payload.count({
        collection: 'time-entries',
        overrideAccess: true,
        where: { project: { equals: project.id } },
      }),
    ).toMatchObject({ totalDocs: 6 })
  })
})
