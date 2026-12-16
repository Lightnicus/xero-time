import { APIError } from 'payload'

import { environment, type AccountEmailEnvironment } from './env'

import type { EmailAdapter, Payload, SendEmailOptions } from 'payload'

export const BREVO_ADAPTER_NAME = 'brevo-rest'

const BREVO_SEND_URL = 'https://api.brevo.com/v3/smtp/email'

type BrevoAddress = { email: string; name?: string }

/** Payload's messages give plain addresses or { name, address } objects, singly or as a list. */
const toBrevoAddresses = (value: SendEmailOptions['to']): BrevoAddress[] => {
  if (!value) return []
  const list = Array.isArray(value) ? value : [value]
  return list.flatMap((item) => {
    if (typeof item === 'string') return item.trim() ? [{ email: item.trim() }] : []
    return item.address ? [{ email: item.address, ...(item.name ? { name: item.name } : {}) }] : []
  })
}

const content = (value: SendEmailOptions['html']): string | undefined => {
  if (value === undefined || value === null) return undefined
  const text = typeof value === 'string' ? value : value.toString()
  return text.length > 0 ? text : undefined
}

/** Payload email adapter for Brevo's transactional email REST API. */
export const brevoAdapter =
  (config: { apiKey: string; fromAddress: string; fromName: string }): EmailAdapter =>
  () => ({
    defaultFromAddress: config.fromAddress,
    defaultFromName: config.fromName,
    name: BREVO_ADAPTER_NAME,
    sendEmail: async (message) => {
      const to = toBrevoAddresses(message.to)
      if (to.length === 0) throw new APIError('Email has no recipient.', 400)
      const htmlContent = content(message.html)
      const textContent = content(message.text)
      const replyTo = toBrevoAddresses(message.replyTo)[0]
      const response = await fetch(BREVO_SEND_URL, {
        body: JSON.stringify({
          sender: { email: config.fromAddress, name: config.fromName },
          subject: message.subject ?? '',
          to,
          ...(htmlContent ? { htmlContent } : {}),
          ...(textContent ? { textContent } : {}),
          ...(replyTo ? { replyTo } : {}),
        }),
        headers: {
          accept: 'application/json',
          'api-key': config.apiKey,
          'content-type': 'application/json',
        },
        method: 'POST',
      })
      const rawBody = await response.text()
      let data: unknown
      try {
        data = rawBody ? JSON.parse(rawBody) : undefined
      } catch {
        data = undefined
      }
      if (response.ok) return data
      const detail =
        data && typeof data === 'object' && 'message' in data
          ? String((data as { message: unknown }).message)
          : rawBody.slice(0, 300)
      throw new APIError(
        `Error sending email: ${response.status}${detail ? ` - ${detail}` : ''}`,
        response.status,
      )
    },
  })

export function createAccountEmailAdapter(
  config: AccountEmailEnvironment,
): EmailAdapter | undefined {
  if (!config.configured) return undefined
  return brevoAdapter(config)
}

export const accountEmailAdapter = createAccountEmailAdapter(environment.accountEmail)

export function canDeliverAccountEmail(payload: Payload): boolean {
  return environment.accountEmail.configured && payload.email?.name === BREVO_ADAPTER_NAME
}

/**
 * Where the app's own notices go: the notification email from Business Settings, or else every
 * user's sign-in address (the app has a single user).
 */
export async function notificationEmailAddresses(payload: Payload): Promise<string[]> {
  const settings = await payload.findGlobal({
    slug: 'business-settings',
    depth: 0,
    overrideAccess: true,
  })
  const configured =
    typeof settings.notificationEmail === 'string' ? settings.notificationEmail.trim() : ''
  if (configured) return [configured]

  const users = await payload.find({
    collection: 'users',
    depth: 0,
    limit: 10,
    overrideAccess: true,
    pagination: false,
    select: { email: true },
  })
  return users.docs.map((user) => user.email).filter(Boolean)
}
