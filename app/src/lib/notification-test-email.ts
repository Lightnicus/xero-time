import { canDeliverAccountEmail, notificationEmailAddresses } from '@/lib/account-email'
import { logServerEvent } from '@/lib/observability/logger'

import type { Endpoint } from 'payload'

/**
 * POST /api/globals/business-settings/send-test-email: sends a test email to the notification
 * address, so the email setup can be checked without waiting for a real notice.
 */
export const sendTestNotificationEmailEndpoint: Endpoint = {
  method: 'post',
  path: '/send-test-email',
  handler: async (req) => {
    if (!req.user) return Response.json({ error: 'Sign in first.' }, { status: 401 })
    if (!canDeliverAccountEmail(req.payload)) {
      return Response.json(
        { error: 'Email delivery is not configured (ACCOUNT_EMAIL_DELIVERY_MODE is manual).' },
        { status: 409 },
      )
    }
    const to = await notificationEmailAddresses(req.payload)
    if (to.length === 0) {
      return Response.json({ error: 'There is no address to send to.' }, { status: 409 })
    }
    try {
      await req.payload.sendEmail({
        html: '<p>This is a test. Notices from this app, such as “SLA invoice ready”, will arrive at this address.</p>',
        subject: 'Test email',
        text: 'This is a test. Notices from this app, such as "SLA invoice ready", will arrive at this address.',
        to,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown'
      logServerEvent(req.payload, 'warn', 'email.test-failed', { error: message })
      return Response.json({ error: message }, { status: 502 })
    }
    logServerEvent(req.payload, 'info', 'email.test-sent', { recipients: to.length })
    return Response.json({ sent: true, to })
  },
}
