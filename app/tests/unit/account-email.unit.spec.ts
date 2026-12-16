import { afterEach, describe, expect, it, vi } from 'vitest'

import { BREVO_ADAPTER_NAME, createAccountEmailAdapter } from '@/lib/account-email'
import { parseAccountEmailEnvironment, type AccountEmailEnvironment } from '@/lib/env'

import type { Payload } from 'payload'

const brevoConfig: AccountEmailEnvironment = {
  apiKey: 'xkeysib-unit-test-key',
  configured: true,
  deliveryMode: 'brevo',
  fromAddress: 'time@example.com',
  fromName: 'Project Time',
}

const brevoValues = {
  ACCOUNT_EMAIL_DELIVERY_MODE: 'brevo',
  BREVO_API_KEY: 'xkeysib-valid',
  EMAIL_FROM_ADDRESS: 'time@example.com',
  EMAIL_FROM_NAME: 'Project Time',
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('account email configuration', () => {
  it('defaults to manual delivery and does not initialize an adapter', () => {
    const config = parseAccountEmailEnvironment({})

    expect(config).toEqual({ configured: false, deliveryMode: 'manual' })
    expect(createAccountEmailAdapter(config)).toBeUndefined()
  })

  it('keeps the manual safety switch effective even when Brevo values are staged', () => {
    expect(
      parseAccountEmailEnvironment({ ...brevoValues, ACCOUNT_EMAIL_DELIVERY_MODE: 'manual' }),
    ).toEqual({ configured: false, deliveryMode: 'manual' })
  })

  it('accepts a complete Brevo configuration', () => {
    expect(parseAccountEmailEnvironment(brevoValues)).toEqual({
      apiKey: 'xkeysib-valid',
      configured: true,
      deliveryMode: 'brevo',
      fromAddress: 'time@example.com',
      fromName: 'Project Time',
    })
  })

  it('fails closed when Brevo configuration is missing or unsafe', () => {
    expect(() => parseAccountEmailEnvironment({ ACCOUNT_EMAIL_DELIVERY_MODE: 'resend' })).toThrow(
      /manual or brevo/,
    )
    expect(() => parseAccountEmailEnvironment({ ACCOUNT_EMAIL_DELIVERY_MODE: 'brevo' })).toThrow(
      /are required/,
    )
    expect(() =>
      parseAccountEmailEnvironment({ ...brevoValues, BREVO_API_KEY: 'xkeysib invalid' }),
    ).toThrow(/API key/)
    expect(() =>
      parseAccountEmailEnvironment({ ...brevoValues, EMAIL_FROM_ADDRESS: 'not-an-email' }),
    ).toThrow(/valid email address/)
    expect(() =>
      parseAccountEmailEnvironment({ ...brevoValues, EMAIL_FROM_NAME: 'Project\nTime' }),
    ).toThrow(/single-line name/)
  })

  it('sends through Brevo with the configured sender', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ messageId: '<id@smtp-relay.mailin.fr>' }), {
        headers: { 'Content-Type': 'application/json' },
        status: 201,
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const adapter = createAccountEmailAdapter(brevoConfig)
    const email = adapter?.({ payload: {} as Payload })

    expect(email?.name).toBe(BREVO_ADAPTER_NAME)
    expect(email?.defaultFromAddress).toBe('time@example.com')
    expect(email?.defaultFromName).toBe('Project Time')

    await email?.sendEmail({
      html: '<p>Follow the setup link.</p>',
      subject: 'Account setup',
      text: 'Follow the setup link.',
      to: ['invitee@example.com', { address: 'second@example.com', name: 'Second' }],
    })

    expect(fetchMock).toHaveBeenCalledOnce()
    const [endpoint, request] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(endpoint).toBe('https://api.brevo.com/v3/smtp/email')
    expect(request.headers).toEqual({
      accept: 'application/json',
      'api-key': 'xkeysib-unit-test-key',
      'content-type': 'application/json',
    })
    expect(JSON.parse(String(request.body))).toEqual({
      htmlContent: '<p>Follow the setup link.</p>',
      sender: { email: 'time@example.com', name: 'Project Time' },
      subject: 'Account setup',
      textContent: 'Follow the setup link.',
      to: [{ email: 'invitee@example.com' }, { email: 'second@example.com', name: 'Second' }],
    })
  })

  it("reports Brevo's error message when a send is refused", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ code: 'unauthorized', message: 'Key not found' }), {
          status: 401,
        }),
      ),
    )
    const email = createAccountEmailAdapter(brevoConfig)?.({ payload: {} as Payload })

    await expect(
      email?.sendEmail({ subject: 'Hello', text: 'Hi', to: 'me@example.com' }),
    ).rejects.toThrow('Error sending email: 401 - Key not found')
  })
})
