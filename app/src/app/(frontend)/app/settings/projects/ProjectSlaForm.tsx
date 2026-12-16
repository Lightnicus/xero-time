'use client'

import { useActionState, useState } from 'react'

import { PendingSubmitButton } from '@/app/(frontend)/_components/PendingControls'

import { type ProjectSlaActionState, updateProjectSlaAction } from './actions'

type ProjectSlaFormProps = {
  /** Month offered as the first month: the saved one while enabled, otherwise the current one. */
  defaultStartPeriod: string
  enabled: boolean
  hoursChanges: { fromPeriod: string; hoursPerMonth: number }[]
  hoursPerMonth: null | number
  projectID: string
}

type ChangeRow = { fromPeriod: string; hours: string; key: number }

const initialState: ProjectSlaActionState = { message: null }

export function ProjectSlaForm({
  defaultStartPeriod,
  enabled,
  hoursChanges,
  hoursPerMonth,
  projectID,
}: ProjectSlaFormProps) {
  const [state, formAction] = useActionState(updateProjectSlaAction, initialState)
  const [rows, setRows] = useState<ChangeRow[]>(() =>
    hoursChanges.map((change, index) => ({
      fromPeriod: change.fromPeriod,
      hours: String(change.hoursPerMonth),
      key: index,
    })),
  )
  const addRow = () =>
    setRows((current) => [
      ...current,
      { fromPeriod: '', hours: '', key: Math.max(-1, ...current.map((row) => row.key)) + 1 },
    ])
  const removeRow = (key: number) => setRows((current) => current.filter((row) => row.key !== key))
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

      <fieldset className="sla-hours-changes">
        <legend>Hours changes</legend>
        <small>
          From each month listed, charge these hours instead, until the next change. 0 hours stops
          the SLA from that month.
        </small>
        {rows.map((row, index) => (
          <div className="sla-hours-change-row" key={row.key}>
            <label className="field">
              <span>From month</span>
              <input
                aria-label={`Hours change ${index + 1}: from month`}
                defaultValue={row.fromPeriod}
                name="slaChangeFromPeriod"
                required
                type="month"
              />
            </label>
            <label className="field">
              <span>Hours per month</span>
              <input
                aria-label={`Hours change ${index + 1}: hours per month`}
                defaultValue={row.hours}
                inputMode="decimal"
                min="0"
                name="slaChangeHours"
                required
                step="0.25"
                type="number"
              />
            </label>
            <button
              className="button button-secondary"
              onClick={() => removeRow(row.key)}
              type="button"
            >
              Remove
            </button>
          </div>
        ))}
        {state.fieldErrors?.slaHoursChanges && (
          <small className="field-error">{state.fieldErrors.slaHoursChanges}</small>
        )}
        <button className="button button-secondary" onClick={addRow} type="button">
          Add hours change
        </button>
      </fieldset>

      <PendingSubmitButton className="button button-secondary" pendingLabel="Saving…">
        Save SLA
      </PendingSubmitButton>
    </form>
  )
}
