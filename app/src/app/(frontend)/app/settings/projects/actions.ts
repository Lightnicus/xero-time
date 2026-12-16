'use server'

import { revalidatePath } from 'next/cache'
import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { ValidationError } from 'payload'

import { parseSlaHoursChanges, validateSlaHours, validateSlaPeriod } from '@/lib/billing/sla'
import { prepareDueSlaCharges } from '@/lib/billing/sla-charges'
import { validateOptionalXeroID } from '@/lib/domain/validation'
import { requireAppSession } from '@/lib/member-app/session'
import { confirmProjectRateRecalculation } from '@/lib/projects/rate-recalculation'
import { enforceRateLimit, rateLimitKey } from '@/lib/security/rate-limit'

const value = (formData: FormData, name: string): string => {
  const item = formData.get(name)
  return typeof item === 'string' ? item : ''
}

export type ProjectXeroItemField = 'confirmUnbilledImpact' | 'xeroItemId'

export type ProjectXeroItemActionState = {
  fieldErrors?: Partial<Record<ProjectXeroItemField, string>>
  message: null | string
}

export async function updateProjectXeroItemAction(
  _previousState: ProjectXeroItemActionState,
  formData: FormData,
): Promise<ProjectXeroItemActionState> {
  const session = await requireAppSession()
  const projectID = value(formData, 'projectID').trim()
  const xeroItemId = value(formData, 'xeroItemId').trim()
  const fieldErrors: NonNullable<ProjectXeroItemActionState['fieldErrors']> = {}
  if (!projectID || projectID.length > 100) {
    return { message: 'The selected project is unavailable.' }
  }
  if (!xeroItemId) {
    fieldErrors.xeroItemId = 'Choose a Xero invoice item.'
  } else if (validateOptionalXeroID(xeroItemId) !== true) {
    fieldErrors.xeroItemId = 'Choose a Xero invoice item from the refreshed list.'
  }
  if (Object.keys(fieldErrors).length > 0) {
    return { fieldErrors, message: 'Check the project item settings and try again.' }
  }

  try {
    await enforceRateLimit(session.payload, {
      key: rateLimitKey(await headers(), String(session.user.id)),
      limit: 40,
      scope: 'command.project-xero-item',
      windowMs: 15 * 60_000,
    })
    await session.payload.update({
      collection: 'projects',
      data: {
        confirmUnbilledImpact: value(formData, 'confirmUnbilledImpact') === 'yes',
        xeroItemId: xeroItemId || null,
      } as never,
      depth: 0,
      id: projectID,
      overrideAccess: true,
      req: session.req,
    })
  } catch (error) {
    if (error instanceof ValidationError) {
      const payloadErrors: NonNullable<ProjectXeroItemActionState['fieldErrors']> = {}
      for (const item of error.data.errors) {
        if (item.path === 'xeroItemId' || item.path === 'confirmUnbilledImpact') {
          payloadErrors[item.path] = item.message
        }
      }
      return {
        fieldErrors: payloadErrors,
        message: error.data.errors[0]?.message ?? 'The project invoice item could not be saved.',
      }
    }
    return {
      message:
        'The project invoice item could not be saved. Refresh Xero reference data and try again.',
    }
  }

  revalidatePath('/app/settings/projects')
  revalidatePath('/app/billing')
  redirect(
    `/app/settings/projects?item=saved&itemProject=${encodeURIComponent(projectID)}#project-item-${encodeURIComponent(projectID)}`,
  )
}

export type ProjectSlaField = 'slaHoursChanges' | 'slaHoursPerMonth' | 'slaStartPeriod'

export type ProjectSlaActionState = {
  fieldErrors?: Partial<Record<ProjectSlaField, string>>
  message: null | string
}

export async function updateProjectSlaAction(
  _previousState: ProjectSlaActionState,
  formData: FormData,
): Promise<ProjectSlaActionState> {
  const session = await requireAppSession()
  const projectID = value(formData, 'projectID').trim()
  if (!projectID || projectID.length > 100) {
    return { message: 'The selected project is unavailable.' }
  }
  const enabled = value(formData, 'slaEnabled') === 'yes'
  const hoursText = value(formData, 'slaHoursPerMonth').trim()
  const hours = hoursText ? Number(hoursText) : null
  const startPeriod = value(formData, 'slaStartPeriod').trim() || null
  const fieldErrors: NonNullable<ProjectSlaActionState['fieldErrors']> = {}
  const hoursError = validateSlaHours(hours)
  if (hoursError !== true || (enabled && hours === null)) {
    fieldErrors.slaHoursPerMonth =
      hoursError === true ? 'Enter the SLA hours per month.' : hoursError
  }
  const periodError = validateSlaPeriod(startPeriod)
  if (periodError !== true) fieldErrors.slaStartPeriod = periodError
  const changeMonths = formData.getAll('slaChangeFromPeriod').map(String)
  const changeHours = formData.getAll('slaChangeHours').map(String)
  const hoursChanges = parseSlaHoursChanges(
    changeMonths.map((fromPeriod, index) => ({
      fromPeriod: fromPeriod.trim(),
      hoursPerMonth: changeHours[index]?.trim() ? Number(changeHours[index]) : null,
    })),
  )
  if (hoursChanges === null || changeMonths.length !== changeHours.length) {
    fieldErrors.slaHoursChanges =
      'Give each hours change its own month and 0 or more hours (0 stops the SLA).'
  } else if (startPeriod && hoursChanges.some((change) => change.fromPeriod <= startPeriod)) {
    fieldErrors.slaHoursChanges = 'Each hours change must start after the first month.'
  }
  if (Object.keys(fieldErrors).length > 0) {
    return { fieldErrors, message: 'Check the SLA settings and try again.' }
  }

  try {
    await enforceRateLimit(session.payload, {
      key: rateLimitKey(await headers(), String(session.user.id)),
      limit: 40,
      scope: 'command.project-sla',
      windowMs: 15 * 60_000,
    })
    await session.payload.update({
      collection: 'projects',
      data: {
        slaEnabled: enabled,
        slaHoursChanges: hoursChanges ?? [],
        slaHoursPerMonth: hours,
        slaStartPeriod: startPeriod,
      },
      depth: 0,
      id: projectID,
      overrideAccess: true,
      req: session.req,
    })
  } catch (error) {
    if (error instanceof ValidationError) {
      const payloadErrors: NonNullable<ProjectSlaActionState['fieldErrors']> = {}
      for (const item of error.data.errors) {
        if (
          item.path === 'slaHoursChanges' ||
          item.path === 'slaHoursPerMonth' ||
          item.path === 'slaStartPeriod'
        ) {
          payloadErrors[item.path] = item.message
        }
      }
      return {
        fieldErrors: payloadErrors,
        message: error.data.errors[0]?.message ?? 'The SLA settings could not be saved.',
      }
    }
    return { message: 'The SLA settings could not be saved. Try again.' }
  }

  // Prepare a due month straight away rather than waiting for the next scheduled run.
  try {
    if (enabled) await prepareDueSlaCharges(session.payload)
  } catch {
    // The scheduled run and the billing page retry, and the billing page reports a failure.
  }
  revalidatePath('/app/settings/projects')
  revalidatePath('/app/billing')
  redirect(
    `/app/settings/projects?sla=saved&slaProject=${encodeURIComponent(projectID)}#project-sla-${encodeURIComponent(projectID)}`,
  )
}

export async function recalculateProjectRatesAction(formData: FormData): Promise<void> {
  const session = await requireAppSession()

  try {
    await enforceRateLimit(session.payload, {
      key: rateLimitKey(await headers(), String(session.user.id)),
      limit: 20,
      scope: 'command.project-rate',
      windowMs: 15 * 60_000,
    })
    const count = await confirmProjectRateRecalculation(session, {
      confirmation: value(formData, 'confirmation'),
      expectedHash: value(formData, 'expectedHash'),
      projectID: value(formData, 'projectID'),
      reason: value(formData, 'reason'),
    })
    revalidatePath('/app/settings/projects')
    revalidatePath('/app/billing')
    redirect(`/app/settings/projects?updated=${count}`)
  } catch (error) {
    if (error && typeof error === 'object' && 'digest' in error) throw error
    redirect(
      `/app/settings/projects?project=${encodeURIComponent(value(formData, 'projectID'))}&error=stale`,
    )
  }
}
