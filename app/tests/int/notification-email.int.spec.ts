// @vitest-environment node

import { createLocalReq, getPayload, registerFirstUserOperation, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { notificationEmailAddresses } from '@/lib/account-email'
import { sendTestNotificationEmailEndpoint } from '@/lib/notification-test-email'
import config from '@/payload.config'

import type { PayloadRequest } from 'payload'

let payload: Payload
let ownerReq: PayloadRequest

const clear = async () => {
  for (const slug of ['audit-events', 'users']) {
    await payload.db.collections[slug]?.deleteMany({})
    await payload.db.versions[slug]?.deleteMany({})
  }
  await payload.db.connection.db?.collection('application_bootstrap_locks').deleteMany({})
}

const setNotificationEmail = (notificationEmail: null | string) =>
  payload.updateGlobal({
    slug: 'business-settings',
    data: { notificationEmail },
    overrideAccess: true,
    req: ownerReq,
  })

describe.sequential('notification email', () => {
  beforeAll(async () => {
    payload = await getPayload({ config })
    await clear()
    const bootstrapped = await registerFirstUserOperation({
      collection: payload.collections.users,
      data: {
        displayName: 'Notice Owner',
        email: 'notice-owner@example.test',
        password: 'notification-integration-password!',
        timezone: 'Pacific/Auckland',
      } as never,
      req: await createLocalReq({}, payload),
    })
    if (!bootstrapped.user) throw new Error('Owner bootstrap failed.')
    ownerReq = await createLocalReq({ user: bootstrapped.user as never }, payload)
  })

  afterAll(async () => {
    if (!payload) return
    await setNotificationEmail(null)
    await clear()
  })

  it('sends notices to the sign-in email until a notification email is set', async () => {
    await setNotificationEmail(null)
    await expect(notificationEmailAddresses(payload)).resolves.toEqual([
      'notice-owner@example.test',
    ])

    await setNotificationEmail('notices@example.test')
    await expect(notificationEmailAddresses(payload)).resolves.toEqual(['notices@example.test'])

    await expect(setNotificationEmail('not an address')).rejects.toThrow(
      /invalid: .*Notification Email/,
    )
  })

  it('only sends a test email for a signed-in user with delivery configured', async () => {
    const signedOut = await sendTestNotificationEmailEndpoint.handler(
      await createLocalReq({}, payload),
    )
    expect(signedOut.status).toBe(401)

    // Tests run with ACCOUNT_EMAIL_DELIVERY_MODE=manual, so nothing can be sent.
    const manual = await sendTestNotificationEmailEndpoint.handler(ownerReq)
    expect(manual.status).toBe(409)
    await expect(manual.json()).resolves.toEqual({
      error: 'Email delivery is not configured (ACCOUNT_EMAIL_DELIVERY_MODE is manual).',
    })
  })
})
