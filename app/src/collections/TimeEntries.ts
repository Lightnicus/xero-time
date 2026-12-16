import { ValidationError } from 'payload'

import {
  authenticatedField,
  editableTimeOnly,
  systemFieldWrite,
  unbilledTimeOnly,
} from '@/access/domain'
import { authenticated, isSignedIn, signedInAdmin } from '@/access/roles'
import { MAX_SLA_HOURS_PER_MONTH, isValidSlaPeriod, slaPeriodStartDate } from '@/lib/billing/sla'
import {
  DEFAULT_TIMEZONE,
  MAX_TIME_ENTRY_SECONDS,
  formatCalendarDateInTimezone,
  isRecord,
  isValidCalendarDate,
  isValidCurrencyCode,
  isValidIanaTimezone,
  relationshipID,
  timezoneOptions,
  validateCalendarDate,
  validateIanaTimezone,
} from '@/lib/domain/validation'

import type {
  CollectionBeforeChangeHook,
  CollectionBeforeDeleteHook,
  CollectionBeforeOperationHook,
  CollectionConfig,
  CollectionBeforeValidateHook,
  CollectionSlug,
  FilterOptions,
  PayloadRequest,
  Validate,
  Where,
} from 'payload'

const CUSTOMERS_SLUG = 'customers' as CollectionSlug
const PROJECTS_SLUG = 'projects' as CollectionSlug
const USERS_SLUG = 'users' as CollectionSlug
const MINUTE_MS = 60_000
const deleteAccessOverrides = new WeakMap<PayloadRequest, boolean>()
const requestedUpdateFields = new WeakMap<PayloadRequest, Set<string>>()

/** Required on trusted Local API calls that perform one exact billing transition. */
export const TIME_ENTRY_BILLING_MUTATION_CONTEXT = 'allowTimeEntryBillingMutation'
export type TimeEntryBillingMutation = 'export' | 'release' | 'reserve'
/** Required on the trusted Local API call that creates a monthly SLA charge. */
export const TIME_ENTRY_SLA_CHARGE_CONTEXT = 'createSlaCharge'

type TimeEntryHookDocument = Record<string, unknown> & { id: number | string }

const activeOrCurrentTimeRelationship =
  (field: 'owner' | 'project', activeFilter: Where): FilterOptions =>
  async ({ id, req }) => {
    if (typeof id === 'undefined') return activeFilter

    try {
      const existingEntry = await req.payload.findByID({
        collection: 'time-entries' as CollectionSlug,
        id,
        depth: 0,
        overrideAccess: true,
        req,
      })
      const existingRelationshipID = relationshipID(
        isRecord(existingEntry) ? existingEntry[field] : null,
      )

      return existingRelationshipID === null
        ? activeFilter
        : {
            or: [activeFilter, { id: { equals: existingRelationshipID } }],
          }
    } catch {
      return activeFilter
    }
  }

const activeOrCurrentProject = activeOrCurrentTimeRelationship('project', {
  status: { equals: 'active' },
})

const timeEntryValidationError = (path: string, message: string, req: PayloadRequest): never => {
  throw new ValidationError({
    collection: 'time-entries',
    errors: [{ message, path }],
    req,
  })
}

const parseDate = (value: unknown): Date | null => {
  if (typeof value !== 'string' && !(value instanceof Date)) return null

  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

const activeUserTimezone = (user: unknown): string | null => {
  if (!isRecord(user) || !isSignedIn(user)) return null

  const timezone = (user as Record<string, unknown>).timezone

  return isValidIanaTimezone(timezone) ? timezone : null
}

const validateDescription: Validate<string> = (value) =>
  typeof value === 'string' && value.trim().length > 0 ? true : 'Describe the work performed.'

const MAX_SLA_CHARGE_SECONDS = MAX_SLA_HOURS_PER_MONTH * 60 * 60

/** SLA charges (marked by `slaPeriod`) may exceed the 24-hour limit of worked time. */
const validateDurationSeconds: Validate<number> = (value, { siblingData }) => {
  const max =
    isRecord(siblingData) && isValidSlaPeriod(siblingData.slaPeriod)
      ? MAX_SLA_CHARGE_SECONDS
      : MAX_TIME_ENTRY_SECONDS
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 60 &&
    value % 60 === 0 &&
    value <= max
    ? true
    : 'Duration must be a positive whole number of minutes within the allowed maximum.'
}

/**
 * A monthly SLA charge is created only by the SLA job (`slaPeriod` is system-written). Its
 * duration is the project's monthly hours and its work date is the first day of the month; later
 * system updates (rate recalculation, customer moves, billing transitions) keep both.
 */
const normalizeSlaCharge = (
  data: Partial<TimeEntryHookDocument>,
  merged: Record<string, unknown>,
  operation: string,
  req: PayloadRequest,
): Partial<TimeEntryHookDocument> => {
  if (operation !== 'create') return data
  if (req.context?.[TIME_ENTRY_SLA_CHARGE_CONTEXT] !== true) {
    return timeEntryValidationError(
      'slaPeriod',
      'SLA charges are prepared automatically from the project SLA settings.',
      req,
    )
  }
  const period = merged.slaPeriod as string
  const durationSeconds = merged.durationSeconds
  if (
    typeof durationSeconds !== 'number' ||
    !Number.isSafeInteger(durationSeconds) ||
    durationSeconds < 60 ||
    durationSeconds % 60 !== 0 ||
    durationSeconds > MAX_SLA_CHARGE_SECONDS
  ) {
    return timeEntryValidationError(
      'durationSeconds',
      'An SLA charge needs a positive whole number of minutes.',
      req,
    )
  }
  data.inputMode = 'duration'
  data.startAt = null
  data.endAt = null
  data.enteredHours = null
  data.enteredMinutes = null
  data.workDate = slaPeriodStartDate(period)
  data.timezone = isValidIanaTimezone(merged.timezone) ? merged.timezone : DEFAULT_TIMEZONE
  data.billable = true
  data.billingStatus = 'unbilled'
  data.currentExport = null
  data.reservedAt = null
  data.exportedAt = null
  return data
}

/**
 * Produces one canonical, minute-precise duration while retaining only the fields
 * belonging to the selected source mode.
 */
const normalizeTimeInput: CollectionBeforeValidateHook<TimeEntryHookDocument> = ({
  data,
  operation,
  originalDoc,
  req,
}) => {
  if (!data) return data

  const merged = { ...originalDoc, ...data }
  if (isValidSlaPeriod(merged.slaPeriod)) return normalizeSlaCharge(data, merged, operation, req)
  const inputMode = merged.inputMode
  const timezoneCandidate = merged.timezone ?? activeUserTimezone(req.user) ?? DEFAULT_TIMEZONE

  if (!isValidIanaTimezone(timezoneCandidate)) {
    return timeEntryValidationError('timezone', 'Select a valid IANA timezone.', req)
  }

  data.timezone = timezoneCandidate

  if (inputMode === 'range') {
    const start = parseDate(merged.startAt)
    const end = parseDate(merged.endAt)

    if (!start) {
      return timeEntryValidationError('startAt', 'Enter a valid start date and time.', req)
    }
    if (!end) {
      return timeEntryValidationError('endAt', 'Enter a valid finish date and time.', req)
    }
    if (start.getTime() % MINUTE_MS !== 0 || end.getTime() % MINUTE_MS !== 0) {
      return timeEntryValidationError(
        'startAt',
        'Start and finish times must use whole-minute precision.',
        req,
      )
    }

    const durationSeconds = (end.getTime() - start.getTime()) / 1_000

    if (durationSeconds <= 0) {
      return timeEntryValidationError('endAt', 'Finish must be after start.', req)
    }
    if (durationSeconds > MAX_TIME_ENTRY_SECONDS) {
      return timeEntryValidationError('endAt', 'A time entry cannot exceed 24 hours.', req)
    }

    data.startAt = start.toISOString()
    data.endAt = end.toISOString()
    data.enteredHours = null
    data.enteredMinutes = null
    data.durationSeconds = durationSeconds
    data.workDate = formatCalendarDateInTimezone(start, timezoneCandidate)
  } else if (inputMode === 'duration') {
    const hours = merged.enteredHours ?? 0
    const minutes = merged.enteredMinutes ?? 0

    if (!Number.isSafeInteger(hours) || (hours as number) < 0 || (hours as number) > 24) {
      return timeEntryValidationError(
        'enteredHours',
        'Hours must be a whole number from 0 to 24.',
        req,
      )
    }
    if (!Number.isSafeInteger(minutes) || (minutes as number) < 0 || (minutes as number) > 59) {
      return timeEntryValidationError(
        'enteredMinutes',
        'Minutes must be a whole number from 0 to 59.',
        req,
      )
    }
    if (!isValidCalendarDate(merged.workDate)) {
      return timeEntryValidationError(
        'workDate',
        'Enter a valid work date in YYYY-MM-DD format.',
        req,
      )
    }

    const durationSeconds = ((hours as number) * 60 + (minutes as number)) * 60

    if (durationSeconds <= 0) {
      return timeEntryValidationError('enteredMinutes', 'Enter a duration greater than zero.', req)
    }
    if (durationSeconds > MAX_TIME_ENTRY_SECONDS) {
      return timeEntryValidationError('enteredHours', 'A time entry cannot exceed 24 hours.', req)
    }

    data.startAt = null
    data.endAt = null
    data.enteredHours = hours
    data.enteredMinutes = minutes
    data.durationSeconds = durationSeconds
    data.workDate = merged.workDate
  } else {
    return timeEntryValidationError(
      'inputMode',
      'Choose either start/finish or hours/minutes.',
      req,
    )
  }

  if (operation === 'create') {
    if (isSignedIn(req.user)) {
      data.owner = relationshipID(data.owner) ?? req.user.id
    }

    data.billingStatus = 'unbilled'
    data.currentExport = null
    data.reservedAt = null
    data.exportedAt = null
  }

  return data
}

/** Snapshots the project/customer billing boundary whenever an entry is created or reprojected. */
const deriveProjectBillingData: CollectionBeforeValidateHook<TimeEntryHookDocument> = async ({
  data,
  operation,
  originalDoc,
  req,
}) => {
  if (!data) return data

  const projectWasSubmitted = Object.hasOwn(data, 'project')
  const submittedProjectID = relationshipID(data.project)
  const originalProjectID = relationshipID(originalDoc?.project)
  const projectChanged =
    operation === 'create' ||
    (projectWasSubmitted && String(submittedProjectID) !== String(originalProjectID))

  if (operation === 'update' && !projectChanged) return data

  const projectID = submittedProjectID ?? originalProjectID
  if (projectID === null) return data

  let project: unknown

  try {
    project = await req.payload.findByID({
      collection: PROJECTS_SLUG,
      id: projectID,
      depth: 0,
      overrideAccess: true,
      req,
    })
  } catch {
    return timeEntryValidationError('project', 'Select an existing project.', req)
  }

  if (!isRecord(project)) {
    return timeEntryValidationError('project', 'Select an existing project.', req)
  }
  if (project.status !== 'active') {
    return timeEntryValidationError('project', 'Time can only be added to an active project.', req)
  }

  const customerID = relationshipID(project.customer)
  if (customerID === null) {
    return timeEntryValidationError(
      'project',
      'The selected project does not have a valid customer.',
      req,
    )
  }

  let customer: unknown

  try {
    customer = await req.payload.findByID({
      collection: CUSTOMERS_SLUG,
      id: customerID,
      depth: 0,
      overrideAccess: true,
      req,
    })
  } catch {
    return timeEntryValidationError('project', 'The project customer could not be loaded.', req)
  }

  if (!isRecord(customer)) {
    return timeEntryValidationError('project', 'The project customer could not be loaded.', req)
  }
  if (customer.status !== 'active') {
    return timeEntryValidationError(
      'project',
      'Time can only be added while the project customer is active.',
      req,
    )
  }

  if (
    typeof project.name !== 'string' ||
    typeof project.code !== 'string' ||
    typeof customer.name !== 'string' ||
    !Number.isSafeInteger(project.hourlyRateScaled) ||
    !isValidCurrencyCode(project.currency) ||
    project.currency !== customer.currency
  ) {
    return timeEntryValidationError(
      'project',
      'The selected project has incomplete or inconsistent billing defaults.',
      req,
    )
  }

  data.customer = customerID
  data.customerNameSnapshot = customer.name
  data.projectNameSnapshot = project.name
  data.projectCodeSnapshot = project.code
  data.rateSnapshotScaled = project.hourlyRateScaled
  data.currencySnapshot = project.currency

  if (operation === 'create' && typeof data.billable !== 'boolean') {
    data.billable = project.billableByDefault !== false
  }

  return data
}

const billingMutationIntent = (req: PayloadRequest): null | TimeEntryBillingMutation => {
  const value = req.context?.[TIME_ENTRY_BILLING_MUTATION_CONTEXT]
  return value === 'reserve' || value === 'export' || value === 'release' ? value : null
}

const sameBillingValue = (field: string, left: unknown, right: unknown): boolean => {
  if (left == null && right == null) return true

  if (field === 'currentExport') {
    const leftID = relationshipID(left)
    const rightID = relationshipID(right)
    return leftID !== null && rightID !== null && String(leftID) === String(rightID)
  }

  if (field === 'reservedAt' || field === 'exportedAt') {
    const leftDate = parseDate(left)
    const rightDate = parseDate(right)
    return leftDate !== null && rightDate !== null && leftDate.getTime() === rightDate.getTime()
  }

  return left === right
}

const assertBillingTransition = (
  intent: TimeEntryBillingMutation,
  data: Partial<TimeEntryHookDocument>,
  originalDoc: TimeEntryHookDocument | undefined,
  req: PayloadRequest,
): void => {
  const requestedFields = requestedUpdateFields.get(req)
  const allowedFields = new Set(['billingStatus', 'currentExport', 'exportedAt', 'reservedAt'])

  if (!requestedFields || [...requestedFields].some((field) => !allowedFields.has(field))) {
    return timeEntryValidationError(
      'billingStatus',
      'A protected billing transition may only change billing status timestamps.',
      req,
    )
  }

  const previousStatus = originalDoc?.billingStatus
  const nextStatus = data.billingStatus
  const reservedAt = data.reservedAt
  const exportedAt = data.exportedAt
  const previousExport = relationshipID(originalDoc?.currentExport)
  const nextExport = relationshipID(data.currentExport)

  const validTransition =
    (intent === 'reserve' &&
      previousStatus === 'unbilled' &&
      nextStatus === 'reserved' &&
      nextExport !== null &&
      parseDate(reservedAt) !== null &&
      exportedAt == null) ||
    (intent === 'export' &&
      previousStatus === 'reserved' &&
      nextStatus === 'exported' &&
      previousExport !== null &&
      nextExport !== null &&
      String(nextExport) === String(previousExport) &&
      parseDate(reservedAt) !== null &&
      parseDate(exportedAt) !== null) ||
    (intent === 'release' &&
      (previousStatus === 'reserved' || previousStatus === 'exported') &&
      nextStatus === 'unbilled' &&
      nextExport === null &&
      reservedAt == null &&
      exportedAt == null)

  if (!validTransition) {
    return timeEntryValidationError(
      'billingStatus',
      `Invalid ${intent} transition from ${String(previousStatus)} to ${String(nextStatus)}.`,
      req,
    )
  }
}

const protectBillingLock: CollectionBeforeChangeHook<TimeEntryHookDocument> = ({
  data,
  operation,
  originalDoc,
  req,
}) => {
  if (operation === 'create') return data

  const mutationIntent = billingMutationIntent(req)
  const changesBillingState = ['billingStatus', 'currentExport', 'reservedAt', 'exportedAt'].some(
    (field) =>
      Object.hasOwn(data, field) && !sameBillingValue(field, data[field], originalDoc?.[field]),
  )
  const existingEntryIsLocked = originalDoc?.billingStatus !== 'unbilled'

  if ((changesBillingState || existingEntryIsLocked) && mutationIntent === null) {
    return timeEntryValidationError(
      'billingStatus',
      'This entry is locked by billing. Use the protected export or release/rebill workflow.',
      req,
    )
  }

  if (mutationIntent !== null) {
    assertBillingTransition(mutationIntent, data, originalDoc, req)
  }

  return data
}

const rememberOperationAccessMode: CollectionBeforeOperationHook = ({
  args,
  operation,
  overrideAccess,
  req,
}) => {
  if (operation === 'delete' || operation === 'deleteByID') {
    deleteAccessOverrides.set(req, overrideAccess === true)
  }

  if (operation === 'update' || operation === 'updateByID') {
    const submittedData = 'data' in args && isRecord(args.data) ? args.data : {}
    requestedUpdateFields.set(req, new Set(Object.keys(submittedData)))
  }
}

const protectLockedDelete: CollectionBeforeDeleteHook = async ({ id, req }) => {
  // Ordinary user requests are already filtered to unbilled entries by collection access.
  // The hook is the extra invariant for trusted Local API calls that bypass access entirely.
  if (deleteAccessOverrides.get(req) !== true) return

  const entry = await req.payload.findByID({
    collection: 'time-entries' as CollectionSlug,
    id,
    depth: 0,
    overrideAccess: true,
    req,
  })

  if (isRecord(entry) && entry.billingStatus !== 'unbilled') {
    return timeEntryValidationError(
      'billingStatus',
      'A billing-locked entry cannot be deleted. Release/rebill preserves its history.',
      req,
    )
  }
}

export const TimeEntries: CollectionConfig = {
  slug: 'time-entries' as CollectionSlug,
  labels: {
    plural: 'Time Entries',
    singular: 'Time Entry',
  },
  access: {
    admin: signedInAdmin,
    create: authenticated,
    delete: unbilledTimeOnly,
    read: authenticated,
    readVersions: authenticated,
    update: editableTimeOnly,
  },
  admin: {
    defaultColumns: [
      'workDate',
      'owner',
      'project',
      'durationSeconds',
      'billable',
      'billingStatus',
    ],
    description:
      'Manual time only: enter either a start/finish range or a duration. There is no running timer.',
    group: 'Time',
    listSearchableFields: [
      'description',
      'projectNameSnapshot',
      'projectCodeSnapshot',
      'customerNameSnapshot',
    ],
  },
  defaultSort: '-workDate',
  disableBulkDelete: true,
  disableDuplicate: true,
  fields: [
    {
      type: 'tabs',
      tabs: [
        {
          label: 'Time',
          fields: [
            {
              type: 'row',
              fields: [
                {
                  name: 'owner',
                  type: 'relationship',
                  relationTo: USERS_SLUG,
                  required: true,
                  index: true,
                  maxDepth: 0,
                  access: {
                    create: authenticatedField,
                    read: authenticatedField,
                    update: authenticatedField,
                  },
                  admin: {
                    allowCreate: false,
                    allowEdit: false,
                    description: 'Defaults to the signed-in user.',
                    width: '50%',
                  },
                },
                {
                  name: 'project',
                  type: 'relationship',
                  relationTo: PROJECTS_SLUG,
                  required: true,
                  index: true,
                  filterOptions: activeOrCurrentProject,
                  admin: {
                    allowCreate: false,
                    description: 'Determines customer, currency, and hourly-rate snapshots.',
                    width: '50%',
                  },
                },
              ],
            },
            {
              name: 'currentExport',
              type: 'relationship',
              relationTo: 'invoice-exports',
              maxDepth: 0,
              index: true,
              access: {
                create: systemFieldWrite,
                read: authenticatedField,
                update: systemFieldWrite,
              },
              admin: {
                description:
                  'The active reservation/export allocation. Only billing commands can set or clear it.',
                readOnly: true,
              },
            },
            {
              type: 'row',
              fields: [
                {
                  name: 'inputMode',
                  type: 'select',
                  required: true,
                  defaultValue: 'duration',
                  options: [
                    { label: 'Hours and minutes', value: 'duration' },
                    { label: 'Start and finish', value: 'range' },
                  ],
                  admin: { width: '33%' },
                },
                {
                  name: 'workDate',
                  type: 'text',
                  required: true,
                  index: true,
                  maxLength: 10,
                  validate: validateCalendarDate,
                  admin: {
                    description:
                      'YYYY-MM-DD. For start/finish entries this is derived from the start in the selected timezone.',
                    placeholder: '2026-07-18',
                    width: '33%',
                  },
                },
                {
                  name: 'timezone',
                  type: 'select',
                  required: true,
                  options: timezoneOptions,
                  validate: validateIanaTimezone,
                  admin: {
                    description: 'Defaults to the user timezone, then Pacific/Auckland.',
                    width: '34%',
                  },
                },
              ],
            },
            {
              type: 'row',
              admin: {
                condition: (_, siblingData) =>
                  isRecord(siblingData) && siblingData.inputMode === 'range',
              },
              fields: [
                {
                  name: 'startAt',
                  type: 'date',
                  admin: {
                    date: { pickerAppearance: 'dayAndTime', timeIntervals: 1 },
                    description: 'Whole-minute precision.',
                    width: '50%',
                  },
                },
                {
                  name: 'endAt',
                  type: 'date',
                  admin: {
                    date: { pickerAppearance: 'dayAndTime', timeIntervals: 1 },
                    description: 'Must be after start and no more than 24 hours later.',
                    width: '50%',
                  },
                },
              ],
            },
            {
              type: 'row',
              admin: {
                condition: (_, siblingData) =>
                  isRecord(siblingData) && siblingData.inputMode === 'duration',
              },
              fields: [
                {
                  name: 'enteredHours',
                  type: 'number',
                  min: 0,
                  max: 24,
                  defaultValue: 0,
                  admin: { step: 1, width: '50%' },
                },
                {
                  name: 'enteredMinutes',
                  type: 'number',
                  min: 0,
                  max: 59,
                  defaultValue: 0,
                  admin: { step: 1, width: '50%' },
                },
              ],
            },
            {
              name: 'description',
              type: 'textarea',
              required: true,
              maxLength: 2_000,
              validate: validateDescription,
              admin: {
                description:
                  'Required. Each entry remains a separate mapped line in the Xero invoice preview.',
              },
              hooks: {
                beforeValidate: [({ value }) => (typeof value === 'string' ? value.trim() : value)],
              },
            },
            {
              name: 'billable',
              type: 'checkbox',
              admin: {
                description: 'Defaults from the selected project when the entry is first created.',
              },
            },
          ],
        },
        {
          label: 'Billing snapshot',
          fields: [
            {
              type: 'row',
              fields: [
                {
                  name: 'durationSeconds',
                  type: 'number',
                  required: true,
                  min: 60,
                  validate: validateDurationSeconds,
                  access: {
                    create: systemFieldWrite,
                    read: authenticatedField,
                    update: systemFieldWrite,
                  },
                  admin: {
                    description:
                      'Canonical whole-minute duration derived from the selected input mode.',
                    readOnly: true,
                    step: 60,
                    width: '33%',
                  },
                },
                {
                  name: 'rateSnapshotScaled',
                  label: 'Rate snapshot',
                  type: 'number',
                  required: true,
                  min: 0,
                  access: {
                    create: systemFieldWrite,
                    read: authenticatedField,
                    update: systemFieldWrite,
                  },
                  admin: {
                    components: {
                      Cell: '/components/admin/ScaledCurrencyCell',
                      Field: '/components/admin/ScaledCurrencyField',
                    },
                    custom: { currencyField: 'currencySnapshot' },
                    description:
                      'Exact project hourly rate captured when the entry is created or reprojected.',
                    disableGroupBy: true,
                    disableListFilter: true,
                    readOnly: true,
                    step: 1,
                    width: '33%',
                  },
                },
                {
                  name: 'currencySnapshot',
                  type: 'text',
                  required: true,
                  maxLength: 3,
                  access: {
                    create: systemFieldWrite,
                    read: authenticatedField,
                    update: systemFieldWrite,
                  },
                  admin: {
                    description: 'ISO project/customer currency captured with the rate.',
                    readOnly: true,
                    width: '34%',
                  },
                },
              ],
            },
            {
              name: 'slaPeriod',
              label: 'SLA month',
              type: 'text',
              maxLength: 7,
              access: {
                create: systemFieldWrite,
                read: authenticatedField,
                update: systemFieldWrite,
              },
              admin: {
                description:
                  'Set only on a monthly SLA charge (YYYY-MM). SLA charges are prepared automatically and cannot be edited; delete an unbilled one to skip that month.',
                readOnly: true,
              },
            },
            {
              name: 'customer',
              type: 'relationship',
              relationTo: CUSTOMERS_SLUG,
              required: true,
              index: true,
              maxDepth: 0,
              access: {
                create: systemFieldWrite,
                read: authenticatedField,
                update: systemFieldWrite,
              },
              admin: {
                description:
                  'Derived from the selected project; direct reassignment is prohibited.',
                readOnly: true,
              },
            },
            {
              type: 'row',
              fields: [
                {
                  name: 'customerNameSnapshot',
                  type: 'text',
                  required: true,
                  maxLength: 200,
                  access: {
                    create: systemFieldWrite,
                    read: authenticatedField,
                    update: systemFieldWrite,
                  },
                  admin: { readOnly: true, width: '34%' },
                },
                {
                  name: 'projectNameSnapshot',
                  type: 'text',
                  required: true,
                  maxLength: 200,
                  access: {
                    create: systemFieldWrite,
                    read: authenticatedField,
                    update: systemFieldWrite,
                  },
                  admin: { readOnly: true, width: '33%' },
                },
                {
                  name: 'projectCodeSnapshot',
                  type: 'text',
                  required: true,
                  maxLength: 40,
                  access: {
                    create: systemFieldWrite,
                    read: authenticatedField,
                    update: systemFieldWrite,
                  },
                  admin: { readOnly: true, width: '33%' },
                },
              ],
            },
            {
              type: 'row',
              fields: [
                {
                  name: 'billingStatus',
                  type: 'select',
                  required: true,
                  defaultValue: 'unbilled',
                  index: true,
                  options: [
                    { label: 'Unbilled', value: 'unbilled' },
                    { label: 'Reserved for export', value: 'reserved' },
                    { label: 'Exported', value: 'exported' },
                  ],
                  access: {
                    create: systemFieldWrite,
                    read: authenticatedField,
                    update: systemFieldWrite,
                  },
                  admin: {
                    description:
                      'Only unbilled entries can be edited or deleted. Export and release/rebill workflows update this field with overrideAccess.',
                    readOnly: true,
                    width: '34%',
                  },
                },
                {
                  name: 'reservedAt',
                  type: 'date',
                  access: {
                    create: systemFieldWrite,
                    read: authenticatedField,
                    update: systemFieldWrite,
                  },
                  admin: {
                    date: { pickerAppearance: 'dayAndTime' },
                    readOnly: true,
                    width: '33%',
                  },
                },
                {
                  name: 'exportedAt',
                  type: 'date',
                  access: {
                    create: systemFieldWrite,
                    read: authenticatedField,
                    update: systemFieldWrite,
                  },
                  admin: {
                    date: { pickerAppearance: 'dayAndTime' },
                    readOnly: true,
                    width: '33%',
                  },
                },
              ],
            },
          ],
        },
      ],
    },
  ],
  hooks: {
    beforeChange: [protectBillingLock],
    beforeDelete: [protectLockedDelete],
    beforeOperation: [rememberOperationAccessMode],
    beforeValidate: [normalizeTimeInput, deriveProjectBillingData],
  },
  indexes: [
    { fields: ['owner', 'workDate'] },
    { fields: ['project', 'workDate'] },
    { fields: ['customer', 'billingStatus', 'billable', 'workDate'] },
  ],
  timestamps: true,
  versions: {
    drafts: false,
    maxPerDoc: 100,
  },
}
