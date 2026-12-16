import { ValidationError } from 'payload'

import { authenticatedField, systemFieldWrite } from '@/access/domain'
import { authenticated, signedInAdmin } from '@/access/roles'
import { auditCollectionChange } from '@/lib/audit/change-hooks'
import {
  MAX_SLA_HOURS_CHANGES,
  MAX_SLA_HOURS_PER_MONTH,
  parseSlaHoursChanges,
  slaHoursToSeconds,
  slaPeriodForDate,
  validateSlaHours,
  validateSlaPeriod,
} from '@/lib/billing/sla'
import { formatScaledAmount } from '@/lib/domain/money'
import {
  DEFAULT_CURRENCY,
  DEFAULT_TIMEZONE,
  currencyOptions,
  isValidIanaTimezone,
  isRecord,
  normalizeCurrencyCode,
  relationshipID,
  validateCurrencyCode,
  validateOptionalXeroID,
  validateScaledInteger,
} from '@/lib/domain/validation'
import { attributeChange, attributionFields } from '@/lib/payload/attribution'
import { activeSalesItemReference } from '@/lib/projects/xero-items'

import type {
  CollectionAfterChangeHook,
  CollectionConfig,
  CollectionBeforeChangeHook,
  CollectionBeforeValidateHook,
  CollectionSlug,
  FilterOptions,
  PayloadRequest,
  Validate,
} from 'payload'

const CUSTOMERS_SLUG = 'customers' as CollectionSlug

type ProjectHookDocument = Record<string, unknown> & { id: number | string }

const validateProjectCode: Validate<string> = (value) =>
  typeof value === 'string' && /^[A-Z0-9][A-Z0-9_-]{0,39}$/.test(value)
    ? true
    : 'Use 1–40 uppercase letters, numbers, underscores, or hyphens.'

const validateHourlyRate: Validate<number> = (value) =>
  validateScaledInteger(value) === true
    ? true
    : 'Enter a non-negative hourly rate with no more than four decimal places.'

const activeOrCurrentCustomer: FilterOptions = async ({ id, req }) => {
  const activeCustomer = { status: { equals: 'active' } }
  if (typeof id === 'undefined') return activeCustomer

  try {
    const existingProject = await req.payload.findByID({
      collection: 'projects' as CollectionSlug,
      id,
      depth: 0,
      overrideAccess: true,
      req,
    })
    const existingCustomerID = relationshipID(
      isRecord(existingProject) ? existingProject.customer : null,
    )

    return existingCustomerID === null
      ? activeCustomer
      : {
          or: [activeCustomer, { id: { equals: existingCustomerID } }],
        }
  } catch {
    return activeCustomer
  }
}

const projectValidationError = (path: string, message: string, req: PayloadRequest): never => {
  throw new ValidationError({
    collection: 'projects',
    errors: [{ message, path }],
    req,
  })
}

const commercialFields = [
  'currency',
  'hourlyRateScaled',
  'revenueAccountCode',
  'taxType',
  'trackingCategories',
  'xeroItemId',
] as const

export const protectCommercialChanges: CollectionBeforeChangeHook<ProjectHookDocument> = async ({
  data,
  operation,
  originalDoc,
  req,
}) => {
  if (operation !== 'update') return data
  const changed = commercialFields.some(
    (field) =>
      Object.hasOwn(data, field) &&
      JSON.stringify(data[field] ?? null) !== JSON.stringify(originalDoc?.[field] ?? null),
  )
  if (!changed) return data
  const projectID = originalDoc?.id
  if (typeof projectID !== 'string' && typeof projectID !== 'number') return data
  const entries = await req.payload.find({
    collection: 'time-entries',
    depth: 0,
    limit: 1,
    overrideAccess: true,
    req,
    where: {
      and: [{ project: { equals: projectID } }, { billingStatus: { equals: 'unbilled' } }],
    },
  })
  if (entries.docs.length === 0) return data
  const errors: { message: string; path: string }[] = []
  if (data.confirmUnbilledImpact !== true) {
    errors.push({
      message:
        'Confirm that existing unbilled entries may use the updated project billing configuration.',
      path: 'confirmUnbilledImpact',
    })
  }
  if (errors.length > 0) {
    throw new ValidationError({ collection: 'projects', errors, req })
  }
  return data
}

const itemID = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

/**
 * Resolve every changed project item against the currently pinned tenant.
 * Unchanged mappings are deliberately not revalidated so an unrelated edit
 * remains possible after an item is removed or while Xero is disconnected.
 */
export const validateXeroItemMappingChange: CollectionBeforeChangeHook<
  ProjectHookDocument
> = async ({ data, operation, originalDoc, req }) => {
  const previousID = itemID(originalDoc?.xeroItemId)
  const nextID = itemID(
    Object.hasOwn(data, 'xeroItemId') ? data.xeroItemId : originalDoc?.xeroItemId,
  )
  if (operation !== 'create' && previousID === nextID) return data
  if (operation === 'create' && !nextID) return data

  if (!nextID) {
    data.xeroItemId = null
    data.xeroItemCodeSnapshot = null
    data.xeroItemNameSnapshot = null
    return data
  }

  if (validateOptionalXeroID(nextID) !== true) {
    return projectValidationError('xeroItemId', 'Choose a valid Xero invoice item.', req)
  }

  const connections = await req.payload.find({
    collection: 'xero-connections',
    depth: 0,
    limit: 1,
    overrideAccess: true,
    pagination: false,
    req,
    where: {
      and: [
        { singletonKey: { equals: 'business-accounting' } },
        { status: { equals: 'connected' } },
      ],
    },
  })
  const tenantID = connections.docs[0]?.tenantId
  if (!tenantID) {
    return projectValidationError(
      'xeroItemId',
      'Connect a Xero organisation and refresh reference data before choosing an invoice item.',
      req,
    )
  }

  const references = await req.payload.find({
    collection: 'xero-reference-data',
    depth: 0,
    limit: 1,
    overrideAccess: true,
    pagination: false,
    req,
    where: {
      and: [
        { sourceTenantId: { equals: tenantID } },
        { resourceType: { equals: 'item' } },
        { xeroId: { equals: nextID } },
        { status: { equals: 'active' } },
      ],
    } as never,
  })
  const item = activeSalesItemReference(references.docs[0])
  if (!item || item.id !== nextID) {
    return projectValidationError(
      'xeroItemId',
      'Choose an active sales item from the connected Xero organisation.',
      req,
    )
  }

  data.xeroItemId = item.id
  data.xeroItemCodeSnapshot = item.code
  data.xeroItemNameSnapshot = item.name
  return data
}

/**
 * When a project moves to another customer, its unbilled time moves with it so it can be billed
 * to the new customer. Reserved and exported time keeps the customer it was invoiced under.
 */
const moveUnbilledTimeWithProject: CollectionAfterChangeHook<ProjectHookDocument> = async ({
  doc,
  operation,
  previousDoc,
  req,
}) => {
  if (operation !== 'update') return doc
  const customerID = relationshipID(doc.customer)
  if (customerID === null || String(customerID) === String(relationshipID(previousDoc?.customer)))
    return doc

  const customer = await req.payload.findByID({
    collection: CUSTOMERS_SLUG,
    depth: 0,
    id: customerID,
    overrideAccess: true,
    req,
  })
  const moved = await req.payload.update({
    collection: 'time-entries' as CollectionSlug,
    data: {
      customer: customerID,
      customerNameSnapshot: isRecord(customer) ? customer.name : undefined,
    } as never,
    depth: 0,
    overrideAccess: true,
    req,
    where: {
      and: [{ project: { equals: doc.id } }, { billingStatus: { equals: 'unbilled' } }],
    },
  })
  if (moved.errors.length > 0) {
    throw new ValidationError({
      collection: 'projects',
      errors: [
        {
          message: `${moved.errors.length} unbilled time entries could not be moved to the new customer.`,
          path: 'customer',
        },
      ],
      req,
    })
  }
  return doc
}

/** Enforces the currency boundary at write time instead of relying on the admin form. */
const validateCustomerCurrency: CollectionBeforeValidateHook<ProjectHookDocument> = async ({
  data,
  operation,
  originalDoc,
  req,
}) => {
  if (!data) return data

  const merged = { ...originalDoc, ...data }
  const customerID = relationshipID(merged.customer)
  const originalCustomerID = relationshipID(originalDoc?.customer)
  const customerChanged =
    operation === 'create' || String(customerID) !== String(originalCustomerID)

  if (customerID === null) return data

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
    return projectValidationError('customer', 'Select an existing customer.', req)
  }

  if (!isRecord(customer)) {
    return projectValidationError('customer', 'Select an existing customer.', req)
  }

  if (customerChanged && customer.status !== 'active') {
    return projectValidationError(
      'customer',
      'New projects can only be assigned to an active customer.',
      req,
    )
  }

  const customerCurrency = customer.currency
  const projectCurrency = normalizeCurrencyCode(merged.currency)

  if (
    typeof customerCurrency !== 'string' ||
    typeof projectCurrency !== 'string' ||
    projectCurrency !== customerCurrency
  ) {
    return projectValidationError(
      'currency',
      `Project currency must match the customer currency${
        typeof customerCurrency === 'string' ? ` (${customerCurrency})` : ''
      }.`,
      req,
    )
  }

  return data
}

const businessTimezone = async (req: PayloadRequest): Promise<string> => {
  const settings = await req.payload.findGlobal({
    slug: 'business-settings',
    depth: 0,
    overrideAccess: true,
    req,
  })
  const timezone = isRecord(settings) ? settings.defaultTimezone : null
  return isValidIanaTimezone(timezone) ? timezone : DEFAULT_TIMEZONE
}

/**
 * A monthly SLA needs its hours; the first month defaults to the current one. Scheduled hours
 * changes are validated and kept in month order. The prepared-month
 * cursor is only advanced by the SLA job, so turning an SLA off and on again never re-creates a
 * month that was already prepared (or skipped by deleting its charge).
 */
export const validateSlaSettings: CollectionBeforeChangeHook<ProjectHookDocument> = async ({
  data,
  originalDoc,
  req,
}) => {
  if (Object.hasOwn(data, 'slaHoursChanges')) {
    const changes = parseSlaHoursChanges(data.slaHoursChanges)
    if (changes === null) {
      return projectValidationError(
        'slaHoursChanges',
        `Each hours change needs its own month (YYYY-MM) and 0 to ${MAX_SLA_HOURS_PER_MONTH} hours, with at most ${MAX_SLA_HOURS_CHANGES} changes.`,
        req,
      )
    }
    data.slaHoursChanges = changes
  }
  const merged = { ...originalDoc, ...data }
  if (merged.slaEnabled !== true) return data
  if (slaHoursToSeconds(merged.slaHoursPerMonth) === null) {
    return projectValidationError(
      'slaHoursPerMonth',
      `Enter the SLA hours per month (more than 0, at most ${MAX_SLA_HOURS_PER_MONTH}).`,
      req,
    )
  }
  if (!merged.slaStartPeriod) {
    data.slaStartPeriod = slaPeriodForDate(new Date(), await businessTimezone(req))
  }
  return data
}

export const Projects: CollectionConfig = {
  slug: 'projects' as CollectionSlug,
  labels: {
    plural: 'Projects',
    singular: 'Project',
  },
  access: {
    admin: signedInAdmin,
    create: authenticated,
    delete: () => false,
    read: authenticated,
    readVersions: authenticated,
    update: authenticated,
  },
  admin: {
    defaultColumns: ['code', 'name', 'customer', 'status', 'currency', 'hourlyRateScaled'],
    description:
      'Projects define the customer, currency, and billing defaults snapshotted onto each new time entry.',
    group: 'Customers',
    listSearchableFields: ['name', 'code', 'description'],
    useAsTitle: 'name',
  },
  defaultSort: 'code',
  disableBulkDelete: true,
  disableDuplicate: true,
  fields: [
    {
      type: 'tabs',
      tabs: [
        {
          label: 'Project',
          fields: [
            {
              name: 'customer',
              type: 'relationship',
              relationTo: CUSTOMERS_SLUG,
              required: true,
              index: true,
              filterOptions: activeOrCurrentCustomer,
              admin: {
                allowCreate: false,
                description:
                  "Currency is validated against this customer when the project is saved. Changing the customer moves the project's unbilled time to the new customer.",
              },
            },
            {
              type: 'row',
              fields: [
                {
                  name: 'name',
                  type: 'text',
                  required: true,
                  index: true,
                  maxLength: 200,
                  admin: { width: '67%' },
                  hooks: {
                    beforeValidate: [
                      ({ value }) => (typeof value === 'string' ? value.trim() : value),
                    ],
                  },
                },
                {
                  name: 'code',
                  type: 'text',
                  required: true,
                  unique: true,
                  index: true,
                  maxLength: 40,
                  validate: validateProjectCode,
                  admin: {
                    description: 'Stable short code used in search and invoice descriptions.',
                    width: '33%',
                  },
                  hooks: {
                    beforeValidate: [
                      ({ value }) =>
                        typeof value === 'string'
                          ? value.trim().toUpperCase().replaceAll(/\s+/g, '-')
                          : value,
                    ],
                  },
                },
              ],
            },
            {
              name: 'description',
              type: 'textarea',
              maxLength: 5_000,
              hooks: {
                beforeValidate: [({ value }) => (typeof value === 'string' ? value.trim() : value)],
              },
            },
            {
              type: 'row',
              fields: [
                {
                  name: 'status',
                  type: 'select',
                  required: true,
                  defaultValue: 'active',
                  index: true,
                  options: [
                    { label: 'Active', value: 'active' },
                    { label: 'Archived', value: 'archived' },
                  ],
                  admin: {
                    description:
                      'Archived projects remain attached to historical entries but cannot receive new time.',
                    width: '25%',
                  },
                },
                {
                  name: 'currency',
                  type: 'select',
                  required: true,
                  defaultValue: DEFAULT_CURRENCY,
                  index: true,
                  options: currencyOptions,
                  validate: validateCurrencyCode,
                  admin: {
                    description: 'Must equal the selected customer currency.',
                    width: '25%',
                  },
                  hooks: {
                    beforeValidate: [({ value }) => normalizeCurrencyCode(value)],
                  },
                },
                {
                  name: 'hourlyRateScaled',
                  label: 'Hourly rate',
                  type: 'number',
                  required: true,
                  min: 0,
                  defaultValue: 0,
                  validate: validateHourlyRate,
                  access: {
                    read: authenticatedField,
                  },
                  admin: {
                    components: {
                      Cell: '/components/admin/ScaledCurrencyCell',
                      Field: '/components/admin/ScaledCurrencyField',
                    },
                    description:
                      'API and database value stored as an integer in ten-thousandths of a currency unit. The admin editor converts ordinary currency values automatically.',
                    custom: {
                      inputDescription:
                        'Enter the hourly rate in the project currency, for example 150.00. Up to four decimal places are supported.',
                    },
                    disableGroupBy: true,
                    disableListFilter: true,
                    width: '50%',
                  },
                },
                {
                  name: 'hourlyRateDisplay',
                  type: 'text',
                  virtual: true,
                  access: { read: authenticatedField },
                  admin: { hidden: true },
                  hooks: {
                    afterRead: [
                      ({ siblingData }) =>
                        isRecord(siblingData) &&
                        typeof siblingData.hourlyRateScaled === 'number' &&
                        typeof siblingData.currency === 'string'
                          ? formatScaledAmount(siblingData.hourlyRateScaled, siblingData.currency)
                          : 'Rate unavailable',
                    ],
                  },
                },
                {
                  name: 'billableByDefault',
                  type: 'checkbox',
                  defaultValue: true,
                  admin: {
                    description: 'Applied when a user creates a time entry for this project.',
                    width: '25%',
                  },
                },
              ],
            },
            {
              name: 'lineDescriptionPrefix',
              type: 'text',
              maxLength: 200,
              admin: {
                description:
                  'Optional project-specific text available to the invoice preview formatter.',
              },
              hooks: {
                beforeValidate: [({ value }) => (typeof value === 'string' ? value.trim() : value)],
              },
            },
            {
              type: 'row',
              fields: [
                {
                  name: 'xeroItemId',
                  label: 'Xero invoice item ID',
                  type: 'text',
                  maxLength: 100,
                  validate: validateOptionalXeroID,
                  access: {
                    create: systemFieldWrite,
                    read: authenticatedField,
                    update: systemFieldWrite,
                  },
                  admin: {
                    description:
                      'Protected ItemID mapping set from Projects, rates and Xero items in the application.',
                    readOnly: true,
                    width: '34%',
                  },
                  hooks: {
                    beforeValidate: [
                      ({ value }) => (typeof value === 'string' ? value.trim() || null : value),
                    ],
                  },
                },
                {
                  name: 'xeroItemCodeSnapshot',
                  label: 'Xero item code snapshot',
                  type: 'text',
                  maxLength: 30,
                  access: {
                    create: systemFieldWrite,
                    read: authenticatedField,
                    update: systemFieldWrite,
                  },
                  admin: {
                    description: 'Last confirmed provider code; exact case is preserved.',
                    readOnly: true,
                    width: '33%',
                  },
                },
                {
                  name: 'xeroItemNameSnapshot',
                  label: 'Xero item name snapshot',
                  type: 'text',
                  maxLength: 50,
                  access: {
                    create: systemFieldWrite,
                    read: authenticatedField,
                    update: systemFieldWrite,
                  },
                  admin: {
                    description: 'Display snapshot only; ItemID remains the durable mapping.',
                    readOnly: true,
                    width: '33%',
                  },
                },
              ],
            },
            {
              type: 'row',
              fields: [
                {
                  name: 'revenueAccountCode',
                  type: 'text',
                  maxLength: 20,
                  access: { read: authenticatedField },
                  admin: {
                    description: 'Optional override; otherwise customer then Billing Settings.',
                    width: '50%',
                  },
                  hooks: {
                    beforeValidate: [
                      ({ value }) =>
                        typeof value === 'string' ? value.trim().toUpperCase() : value,
                    ],
                  },
                },
                {
                  name: 'taxType',
                  type: 'text',
                  maxLength: 50,
                  access: { read: authenticatedField },
                  admin: {
                    description: 'Optional Xero TaxType override.',
                    width: '50%',
                  },
                  hooks: {
                    beforeValidate: [
                      ({ value }) =>
                        typeof value === 'string' ? value.trim().toUpperCase() : value,
                    ],
                  },
                },
              ],
            },
            {
              name: 'trackingCategories',
              type: 'json',
              access: { read: authenticatedField },
              admin: {
                description:
                  'Optional Xero tracking category/option pairs. Empty values inherit future defaults.',
              },
            },
            {
              type: 'row',
              fields: [
                {
                  name: 'confirmUnbilledImpact',
                  type: 'checkbox',
                  virtual: true,
                  admin: {
                    description:
                      'Required for an item/rate/currency/account/tax/tracking change when unbilled entries exist. Future previews may use the change; reserved/exported snapshots remain unchanged.',
                    width: '33%',
                  },
                },
              ],
            },
          ],
        },
        {
          label: 'SLA',
          description:
            'A monthly SLA charges its hours at the project rate on the 1st of each month (business timezone), ready to send to Xero from the billing queue. Time logged on the project is billed separately as usual.',
          fields: [
            {
              type: 'row',
              fields: [
                {
                  name: 'slaEnabled',
                  label: 'Monthly SLA',
                  type: 'checkbox',
                  defaultValue: false,
                  admin: { width: '25%' },
                },
                {
                  name: 'slaHoursPerMonth',
                  label: 'Hours per month',
                  type: 'number',
                  min: 0,
                  max: MAX_SLA_HOURS_PER_MONTH,
                  validate: validateSlaHours,
                  admin: {
                    description: 'Charged at the project hourly rate, for example 10 or 7.5.',
                    step: 0.25,
                    width: '25%',
                  },
                },
                {
                  name: 'slaStartPeriod',
                  label: 'First month',
                  type: 'text',
                  maxLength: 7,
                  validate: validateSlaPeriod,
                  admin: {
                    description: 'YYYY-MM. Defaults to the current month.',
                    placeholder: '2027-01',
                    width: '25%',
                  },
                  hooks: {
                    beforeValidate: [
                      ({ value }) => (typeof value === 'string' ? value.trim() || null : value),
                    ],
                  },
                },
                {
                  name: 'slaLastPreparedPeriod',
                  label: 'Last month prepared',
                  type: 'text',
                  maxLength: 7,
                  access: {
                    create: systemFieldWrite,
                    read: authenticatedField,
                    update: systemFieldWrite,
                  },
                  admin: {
                    description: 'Set when the monthly charge is prepared.',
                    readOnly: true,
                    width: '25%',
                  },
                },
              ],
            },
            {
              name: 'slaHoursChanges',
              label: 'Hours changes',
              type: 'array',
              maxRows: MAX_SLA_HOURS_CHANGES,
              admin: {
                description:
                  'Optional. From each month listed, charge these hours instead (until the next change). 0 hours stops the SLA from that month. Months already prepared keep their hours.',
              },
              fields: [
                {
                  type: 'row',
                  fields: [
                    {
                      name: 'fromPeriod',
                      label: 'From month',
                      type: 'text',
                      required: true,
                      maxLength: 7,
                      validate: validateSlaPeriod,
                      admin: { placeholder: '2027-04', width: '50%' },
                    },
                    {
                      name: 'hoursPerMonth',
                      label: 'Hours per month',
                      type: 'number',
                      required: true,
                      min: 0,
                      max: MAX_SLA_HOURS_PER_MONTH,
                      admin: { step: 0.25, width: '50%' },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
    ...attributionFields,
  ],
  hooks: {
    afterChange: [
      moveUnbilledTimeWithProject,
      auditCollectionChange('project.changed', [
        'billableByDefault',
        'code',
        'currency',
        'customer',
        'hourlyRateScaled',
        'name',
        'revenueAccountCode',
        'slaEnabled',
        'slaHoursChanges',
        'slaHoursPerMonth',
        'slaStartPeriod',
        'status',
        'taxType',
        'trackingCategories',
        'xeroItemCodeSnapshot',
        'xeroItemId',
        'xeroItemNameSnapshot',
      ]),
    ],
    beforeChange: [
      validateXeroItemMappingChange,
      protectCommercialChanges,
      validateSlaSettings,
      attributeChange,
    ],
    beforeValidate: [validateCustomerCurrency],
  },
  indexes: [{ fields: ['customer', 'status'] }, { fields: ['status', 'name'] }],
  timestamps: true,
  versions: {
    drafts: false,
    maxPerDoc: 50,
  },
}
