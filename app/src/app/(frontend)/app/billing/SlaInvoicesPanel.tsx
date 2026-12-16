import Link from 'next/link'

import { PendingSubmitButton } from '@/app/(frontend)/_components/PendingControls'
import { billingBlockerActionLabel, billingBlockerLabel } from '@/lib/billing/remediation'
import { formatSlaHours, nextSlaPeriod, slaPeriodLabel } from '@/lib/billing/sla'
import type { SlaBillingOverview } from '@/lib/billing/sla-charges'
import { formatScaledAmount } from '@/lib/domain/money'

import { createSlaInvoiceAction, skipSlaChargeAction } from './actions'

type ChargeSummaryProps = {
  amountScaled: number
  currency?: string
  customerName: string
  description: string
  durationSeconds: number
  projectCode: string
  projectName: string
  rateScaled: number
  workDate: string
}

function ChargeSummary(entry: ChargeSummaryProps) {
  const money = (value: number) =>
    entry.currency ? formatScaledAmount(value, entry.currency) : String(value)
  return (
    <div>
      <h3>
        {entry.customerName} · {entry.projectCode}
      </h3>
      <p>{entry.description}</p>
      <small>
        {formatSlaHours(entry.durationSeconds)} × {money(entry.rateScaled)}/h ={' '}
        {money(entry.amountScaled)} before tax · invoice dated {entry.workDate}
      </small>
    </div>
  )
}

function SkipChargeForm({ entryID, period }: { entryID: string; period?: string }) {
  return (
    <details className="sla-skip">
      <summary>Skip this month…</summary>
      <form action={skipSlaChargeAction}>
        <input name="entryID" type="hidden" value={entryID} />
        <p>
          The {period ? slaPeriodLabel(period) : ''} charge is deleted and is not prepared again.
        </p>
        <PendingSubmitButton className="button button-danger" pendingLabel="Skipping…">
          Skip {period ? slaPeriodLabel(period) : 'this month'}
        </PendingSubmitButton>
      </form>
    </details>
  )
}

export function SlaInvoicesPanel({
  acceptingNewExports,
  overview,
}: {
  acceptingNewExports: boolean
  overview: SlaBillingOverview
}) {
  const waiting = overview.eligible.length + overview.blocked.length
  if (overview.projects.length === 0 && waiting === 0) return null

  return (
    <section aria-labelledby="sla-invoices-heading" className="panel page-stack" id="sla-invoices">
      <div>
        <p className="eyebrow">Monthly SLAs</p>
        <h2 id="sla-invoices-heading">SLA invoices</h2>
        <p>
          Each SLA project’s monthly charge is prepared on the 1st. Create its draft invoice in Xero
          with one click. Time logged on these projects is billed separately in the queue below.
        </p>
      </div>

      {overview.notPrepared.length > 0 && (
        <div className="notice notice-warning" role="alert">
          The {slaPeriodLabel(overview.currentPeriod)} charge could not be prepared for{' '}
          {overview.notPrepared.map((project) => project.code).join(', ')}. Check that the project
          and its customer are active and the project has a rate, then reload this page.{' '}
          <Link href="/app/settings/projects#sla">Open SLA settings</Link>
        </div>
      )}

      {waiting === 0 ? (
        <p className="muted-copy">
          All SLA invoices are up to date. The{' '}
          {slaPeriodLabel(nextSlaPeriod(overview.currentPeriod))} charges are prepared on the 1st.
        </p>
      ) : (
        <ul className="billing-setup-list">
          {overview.eligible.map((entry) => (
            <li className="billing-setup-item" key={entry.entryID}>
              <ChargeSummary {...entry} />
              <div className="sla-invoice-actions">
                <form action={createSlaInvoiceAction}>
                  <input name="entryID" type="hidden" value={entry.entryID} />
                  <PendingSubmitButton
                    className="button button-primary"
                    disabled={!acceptingNewExports}
                    pendingLabel="Creating invoice…"
                  >
                    Create invoice in Xero
                  </PendingSubmitButton>
                </form>
                <SkipChargeForm entryID={entry.entryID} period={entry.slaPeriod} />
              </div>
            </li>
          ))}
          {overview.blocked.map((entry) => (
            <li className="billing-setup-item" key={entry.entryID}>
              <div>
                <ChargeSummary {...entry} />
                <ul>
                  {entry.blockers.map((item, index) => (
                    <li key={`${item.code}:${index}`}>
                      <strong>{billingBlockerLabel(item.code)}:</strong> {item.message}{' '}
                      {item.remediationHref && (
                        <Link href={item.remediationHref}>
                          {billingBlockerActionLabel(item.code)}
                        </Link>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
              <div className="sla-invoice-actions">
                <SkipChargeForm entryID={entry.entryID} period={entry.slaPeriod} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
