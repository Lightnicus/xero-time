'use client'

import { useActionState } from 'react'

import { PendingSubmitButton } from '@/app/(frontend)/_components/PendingControls'

import { type ProjectSlaActionState, updateProjectSlaAction } from './actions'

type ProjectSlaFormProps = {
  /** Month offered as the first month: the saved one while enabled, otherwise the current one. */
  defaultStartPeriod: string
  enabled: boolean
  hoursPerMonth: null | number
  projectID: string
}

const initialState: ProjectSlaActionState = { message: null }

export function ProjectSlaForm({
  defaultStartPeriod,
  enabled,
  hoursPerMonth,
  projectID,
}: ProjectSlaFormProps) {
  const [state, formAction] = useActionState(updateProjectSlaAction, initialState)
  const hoursID = `project-sla-hours-${projectID}`
  const startID = `project-sla-start-${projectID}`

  return (
    <form action={formAction} className="compact-form">
      <input name="projectID" type="hidden" value={projectID} />

      {state.message && (
        <div aria-live="polite" className="notice notice-warning" role="alert">
          {state.message}
        </div>
      )}

      <label className="confirmation-field">
        <input defaultChecked={enabled} name="slaEnabled" type="checkbox" value="yes" />
        <span>Charge a monthly SLA for this project</span>
      </label>

      <label className="field" htmlFor={hoursID}>
        <span>Hours per month</span>
        <input
          aria-invalid={Boolean(state.fieldErrors?.slaHoursPerMonth)}
          defaultValue={hoursPerMonth ?? ''}
          id={hoursID}
          inputMode="decimal"
          min="0.25"
          name="slaHoursPerMonth"
          step="0.25"
          type="number"
        />
        <small>Charged at the project hourly rate.</small>
        {state.fieldErrors?.slaHoursPerMonth && (
          <small className="field-error">{state.fieldErrors.slaHoursPerMonth}</small>
        )}
      </label>

      <label className="field" htmlFor={startID}>
        <span>First month</span>
        <input
          aria-invalid={Boolean(state.fieldErrors?.slaStartPeriod)}
          defaultValue={defaultStartPeriod}
          id={startID}
          name="slaStartPeriod"
          type="month"
        />
        <small>
          Each month’s charge is prepared on the 1st. An earlier month is caught up straight away.
        </small>
        {state.fieldErrors?.slaStartPeriod && (
          <small className="field-error">{state.fieldErrors.slaStartPeriod}</small>
        )}
      </label>

      <PendingSubmitButton className="button button-secondary" pendingLabel="Saving…">
        Save SLA
      </PendingSubmitButton>
    </form>
  )
}
