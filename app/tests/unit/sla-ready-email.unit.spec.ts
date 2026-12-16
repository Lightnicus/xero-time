import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  canDeliverAccountEmail: vi.fn(() => true),
  recipients: vi.fn(async () => ['me@example.test']),
}))

vi.mock('@/lib/account-email', () => ({
  notificationEmailAddresses: mocks.recipients,
  canDeliverAccountEmail: mocks.canDeliverAccountEmail,
}))

import {
  type PreparedSlaCharge,
  sendSlaChargesReadyEmail,
  slaReadyEmail,
} from '@/lib/billing/sla-ready-email'

import type { Payload } from 'payload'

const january: PreparedSlaCharge = {
  amountScaled: 6_400_000,
  currency: 'NZD',
  durationSeconds: 28_800,
  period: '2027-01',
  projectCode: 'VSLA',
  projectName: 'Venjakob <SLA>',
}
const april: PreparedSlaCharge = {
  ...january,
  amountScaled: 3_200_000,
  durationSeconds: 14_400,
  period: '2027-04',
}

const emailPayload = () => {
  const sendEmail = vi.fn(async () => undefined)
  const payload = { logger: { info: vi.fn(), warn: vi.fn() }, sendEmail } as unknown as Payload
  return { payload, sendEmail }
}

describe('SLA invoice ready email', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.canDeliverAccountEmail.mockReturnValue(true)
  })

  it('names the project, month, hours and amount, and links to the SLA invoices', () => {
    const email = slaReadyEmail({
      billingURL: 'https://time.example.test/app/billing#sla-invoices',
      charges: [january],
    })
    expect(email.subject).toBe('SLA invoice ready: Venjakob <SLA>, January 2027')
    expect(email.text).toContain(
      '- Venjakob <SLA> (VSLA), January 2027: 8 hours, NZD 640.00 before tax',
    )
    expect(email.text).toContain('https://time.example.test/app/billing#sla-invoices')
    expect(email.html).toContain('Venjakob &lt;SLA&gt; (VSLA), January 2027')
    expect(email.html).toContain('href="https://time.example.test/app/billing#sla-invoices"')
  })

  it('lists several charges in one email', () => {
    const email = slaReadyEmail({
      billingURL: 'https://time.example.test/',
      charges: [january, april],
    })
    expect(email.subject).toBe('2 SLA invoices ready')
    expect(email.text).toContain('April 2027: 4 hours, NZD 320.00 before tax')
  })

  it('sends to the app user only when charges were created and email is set up', async () => {
    const { payload, sendEmail } = emailPayload()

    await expect(sendSlaChargesReadyEmail(payload, [])).resolves.toBe(false)
    await expect(sendSlaChargesReadyEmail(payload, [january])).resolves.toBe(true)
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: 'SLA invoice ready: Venjakob <SLA>, January 2027',
        to: ['me@example.test'],
      }),
    )

    mocks.canDeliverAccountEmail.mockReturnValue(false)
    await expect(sendSlaChargesReadyEmail(payload, [january])).resolves.toBe(false)
    expect(sendEmail).toHaveBeenCalledOnce()
  })

  it('never lets a delivery failure reach the caller', async () => {
    const { payload, sendEmail } = emailPayload()
    sendEmail.mockRejectedValueOnce(new Error('Brevo is down'))

    await expect(sendSlaChargesReadyEmail(payload, [january])).resolves.toBe(false)
    expect(payload.logger.warn).toHaveBeenCalled()
  })
})
