import 'server-only'

import { notificationEmailAddresses, canDeliverAccountEmail } from '@/lib/account-email'
import { formatScaledAmount } from '@/lib/domain/money'
import { environment } from '@/lib/env'
import { escapeHTML } from '@/lib/html-escape'
import { logServerEvent } from '@/lib/observability/logger'

import { formatSlaHours, slaPeriodLabel } from './sla'

import type { Payload } from 'payload'

/** A monthly SLA charge that a preparation run has just created. */
export type PreparedSlaCharge = {
  amountScaled: number
  currency: string
  durationSeconds: number
  period: string
  projectCode: string
  projectName: string
}

const chargeLine = (charge: PreparedSlaCharge): string =>
  `${charge.projectName} (${charge.projectCode}), ${slaPeriodLabel(charge.period)}: ` +
  `${formatSlaHours(charge.durationSeconds)}, ${formatScaledAmount(charge.amountScaled, charge.currency)} before tax`

export const slaReadyEmail = (input: {
  billingURL: string
  charges: readonly PreparedSlaCharge[]
}): { html: string; subject: string; text: string } => {
  const [first] = input.charges
  const subject =
    input.charges.length === 1 && first
      ? `SLA invoice ready: ${first.projectName}, ${slaPeriodLabel(first.period)}`
      : `${input.charges.length} SLA invoices ready`
  const intro =
    input.charges.length === 1
      ? 'A monthly SLA charge is ready to invoice:'
      : 'These monthly SLA charges are ready to invoice:'
  const lines = input.charges.map(chargeLine)
  const action = 'Create each invoice in Xero from the SLA invoices section of the billing page.'
  return {
    html: [
      `<p>${escapeHTML(intro)}</p>`,
      `<ul>${lines.map((line) => `<li>${escapeHTML(line)}</li>`).join('')}</ul>`,
      `<p>${escapeHTML(action)}</p>`,
      `<p><a href="${escapeHTML(input.billingURL)}">Open SLA invoices</a></p>`,
    ].join(''),
    subject,
    text: [intro, '', ...lines.map((line) => `- ${line}`), '', action, input.billingURL].join('\n'),
  }
}

/**
 * Tells the app's user about charges a preparation run has just created. Each charge is created by
 * exactly one run (a unique index guards project and month), so each is announced once. Delivery is
 * best-effort: it never affects preparation, and nothing is sent when email is not set up.
 */
export async function sendSlaChargesReadyEmail(
  payload: Payload,
  charges: readonly PreparedSlaCharge[],
): Promise<boolean> {
  if (charges.length === 0) return false
  try {
    if (!canDeliverAccountEmail(payload)) return false
    const recipients = await notificationEmailAddresses(payload)
    if (recipients.length === 0) return false
    const message = slaReadyEmail({
      billingURL: new URL('/app/billing#sla-invoices', environment.serverURL).toString(),
      charges,
    })
    await payload.sendEmail({ ...message, to: recipients })
    logServerEvent(payload, 'info', 'sla.ready-email-sent', {
      charges: charges.length,
      recipients: recipients.length,
    })
    return true
  } catch (error) {
    logServerEvent(payload, 'warn', 'sla.ready-email-failed', {
      error: error instanceof Error ? error.message : 'unknown',
    })
    return false
  }
}
