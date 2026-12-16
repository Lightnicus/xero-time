import { isSignedIn } from '@/access/roles'

import type { Access, FieldAccess, Where } from 'payload'

/** Billed time is locked; only unbilled time can be edited or deleted. */
export const unbilledTimeOnly: Access = ({ req }) => {
  if (!isSignedIn(req.user)) return false
  const unbilled: Where = { billingStatus: { equals: 'unbilled' } }
  return unbilled
}

/**
 * Only unbilled worked time can be edited. Monthly SLA charges are prepared by the app and can be
 * deleted (to skip a month) but not edited.
 */
export const editableTimeOnly: Access = ({ req }) => {
  if (!isSignedIn(req.user)) return false
  const editable: Where = {
    and: [{ billingStatus: { equals: 'unbilled' } }, { slaPeriod: { equals: null } }],
  }
  return editable
}

export const authenticatedField: FieldAccess = ({ req }) => isSignedIn(req.user)

export const systemFieldWrite: FieldAccess = () => false
