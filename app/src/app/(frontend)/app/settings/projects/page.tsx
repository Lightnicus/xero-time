import Link from 'next/link'

import { PageHeader } from '@/app/(frontend)/_components/PageHeader'
import { PendingSubmitButton } from '@/app/(frontend)/_components/PendingControls'
import { durationToQuantityScaled, quantityRateAmountScaled } from '@/lib/billing/math'
import {
  describeSlaHoursChanges,
  formatSlaHours,
  parseSlaHoursChanges,
  slaHoursToSeconds,
  slaPeriodForDate,
  slaPeriodLabel,
} from '@/lib/billing/sla'
import { slaBusinessTimezone } from '@/lib/billing/sla-charges'
import { formatScaledAmount } from '@/lib/domain/money'
import { requireAppSession } from '@/lib/member-app/session'
import { previewProjectRateRecalculation } from '@/lib/projects/rate-recalculation'
import { buildProjectXeroItemOptions } from '@/lib/projects/xero-items'

import { recalculateProjectRatesAction } from './actions'
import { ProjectSlaForm } from './ProjectSlaForm'
import { ProjectXeroItemForm } from './ProjectXeroItemForm'

import type { Metadata } from 'next'

export const metadata: Metadata = { title: 'Project billing | Project Time' }

type SearchParams = {
  error?: string
  item?: string
  itemProject?: string
  project?: string
  sla?: string
  slaProject?: string
  updated?: string
}

type ProjectItemFields = {
  xeroItemCodeSnapshot?: null | string
  xeroItemId?: null | string
  xeroItemNameSnapshot?: null | string
}

const projectItemFields = (project: unknown): ProjectItemFields => project as ProjectItemFields

export default async function ProjectSettingsPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>
}) {
  const session = await requireAppSession()
  const params = await searchParams
  const [projects, connections] = await Promise.all([
    session.payload.find({
      collection: 'projects',
      depth: 1,
      overrideAccess: false,
      pagination: false,
      req: session.req,
      sort: 'code',
    }),
    session.payload.find({
      collection: 'xero-connections',
      depth: 0,
      limit: 1,
      overrideAccess: true,
      pagination: false,
      req: session.req,
      where: {
        and: [
          { singletonKey: { equals: 'business-accounting' } },
          { status: { equals: 'connected' } },
        ],
      },
    }),
  ])
  const connection = connections.docs[0]
  const tenantID = connection?.tenantId
  const itemReferences = tenantID
    ? await session.payload.find({
        collection: 'xero-reference-data',
        depth: 0,
        overrideAccess: true,
        pagination: false,
        req: session.req,
        sort: ['code', 'name'],
        where: {
          and: [
            { sourceTenantId: { equals: tenantID } },
            { resourceType: { equals: 'item' } },
            { status: { equals: 'active' } },
          ],
        } as never,
      })
    : null
  const itemOptions = buildProjectXeroItemOptions(itemReferences?.docs ?? [])
  const referencesLoaded = Boolean(
    connection?.lastReferenceDataSyncAt || (itemReferences?.docs.length ?? 0) > 0,
  )
  const lastReferenceRefresh = connection?.lastReferenceDataSyncAt
    ? new Intl.DateTimeFormat('en-NZ', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: session.user.timezone,
      }).format(new Date(connection.lastReferenceDataSyncAt))
    : null
  const itemProject =
    typeof params.itemProject === 'string'
      ? projects.docs.find((project) => String(project.id) === params.itemProject)
      : null
  const currentSlaPeriod = slaPeriodForDate(new Date(), await slaBusinessTimezone(session.payload))
  const slaProject =
    typeof params.slaProject === 'string'
      ? projects.docs.find((project) => String(project.id) === params.slaProject)
      : null
  const activeProjects = projects.docs.filter((project) => project.status === 'active')
  let preview = null
  if (params.project) {
    try {
      preview = await previewProjectRateRecalculation(session, params.project)
    } catch {
      preview = null
    }
  }

  return (
    <div className="wide-page page-stack">
      <PageHeader
        action={
          <Link className="button button-secondary" href="/admin/collections/projects">
            Manage projects in Payload Admin ↗
          </Link>
        }
        breadcrumb={{ current: 'Project billing', href: '/app/settings', label: 'Settings' }}
        description="Map each project to its Xero sales item, set monthly SLAs, and manage the rates applied to time and invoice previews."
        title="Project billing"
      />

      {params.updated && (
        <div className="notice notice-success" role="status">
          Updated {params.updated} unbilled time {params.updated === '1' ? 'entry' : 'entries'}.
        </div>
      )}
      {params.error && (
        <div className="notice notice-warning" role="alert">
          The project or eligible time changed. Review a fresh recalculation preview.
        </div>
      )}

      {params.item === 'saved' && (
        <div className="notice notice-success" role="status">
          Xero invoice item saved
          {itemProject ? ` for ${itemProject.code} — ${itemProject.name}` : ''}.
        </div>
      )}

      <section className="panel page-stack" id="xero-items">
        <div>
          <h2>Xero invoice items</h2>
          <p>
            The selected sales item fills Xero’s Item column on future invoice lines for that
            project. Existing reserved and exported invoice snapshots never change.
          </p>
          <p className="muted-copy">
            Tracked inventory items are labelled; Xero may reject them when the invoiced quantity
            exceeds available stock.
          </p>
          {connection && (
            <p className="muted-copy">
              Catalogue: {connection.tenantName ?? 'connected Xero organisation'} · Last refreshed{' '}
              {lastReferenceRefresh ?? 'never'}
            </p>
          )}
        </div>

        {!connection && (
          <div className="notice notice-warning" role="alert">
            Connect a Xero organisation before selecting project invoice items.{' '}
            <Link href="/app/settings/xero">Open Xero settings</Link>.
          </div>
        )}
        {connection && !referencesLoaded && (
          <div className="notice notice-warning" role="alert">
            Xero item data has not been loaded yet.{' '}
            <Link href="/app/settings/xero#reference-data">Refresh Xero reference data</Link> before
            assigning project items.
          </div>
        )}
        {connection && referencesLoaded && itemOptions.length === 0 && (
          <div className="notice notice-warning" role="alert">
            No active Xero sales items are available.{' '}
            <Link href="/app/settings/xero#reference-data">Refresh Xero reference data</Link>, then
            check that the item is enabled for sales in Xero.
          </div>
        )}

        <div className="mapping-list">
          {projects.docs.map((project) => {
            const mapping = projectItemFields(project)
            return (
              <article className="mapping-row" id={`project-item-${project.id}`} key={project.id}>
                <div>
                  <strong>{project.code}</strong>
                  <p>{project.name}</p>
                  <small>
                    {typeof project.customer === 'object'
                      ? project.customer.name
                      : project.customer}
                  </small>
                </div>
                <ProjectXeroItemForm
                  configuredCode={mapping.xeroItemCodeSnapshot ?? null}
                  configuredID={mapping.xeroItemId ?? null}
                  configuredName={mapping.xeroItemNameSnapshot ?? null}
                  connected={Boolean(connection)}
                  options={itemOptions}
                  projectID={String(project.id)}
                  referencesLoaded={referencesLoaded}
                />
              </article>
            )
          })}
        </div>
      </section>

      {params.sla === 'saved' && (
        <div className="notice notice-success" role="status">
          SLA settings saved{slaProject ? ` for ${slaProject.code} — ${slaProject.name}` : ''}.
        </div>
      )}

      <section className="panel page-stack" id="sla">
        <div>
          <h2>Monthly SLAs</h2>
          <p>
            A project with an SLA is charged its monthly hours at the project rate on the 1st of
            each month. The charge waits under{' '}
            <Link href="/app/billing#sla-invoices">SLA invoices</Link> on the billing page, ready to
            create in Xero with one click. Time logged on the project is billed separately as usual.
          </p>
        </div>
        <div className="mapping-list">
          {activeProjects.map((project) => {
            const slaSeconds = slaHoursToSeconds(project.slaHoursPerMonth)
            const slaChanges = parseSlaHoursChanges(project.slaHoursChanges) ?? []
            const monthlyAmount =
              slaSeconds === null
                ? null
                : quantityRateAmountScaled(
                    durationToQuantityScaled(slaSeconds),
                    project.hourlyRateScaled,
                  )
            return (
              <article className="mapping-row" id={`project-sla-${project.id}`} key={project.id}>
                <div>
                  <strong>{project.code}</strong>
                  <p>{project.name}</p>
                  <small>
                    {project.slaEnabled && slaSeconds !== null && monthlyAmount !== null
                      ? `${formatSlaHours(slaSeconds)} × ${formatScaledAmount(project.hourlyRateScaled, project.currency)}/h = ${formatScaledAmount(monthlyAmount, project.currency)} per month before tax` +
                        (slaChanges.length > 0
                          ? `, then ${describeSlaHoursChanges(slaChanges)}`
                          : '') +
                        (project.slaLastPreparedPeriod
                          ? ` · prepared through ${slaPeriodLabel(project.slaLastPreparedPeriod)}`
                          : '')
                      : 'No SLA'}
                  </small>
                </div>
                <ProjectSlaForm
                  hoursChanges={(project.slaHoursChanges ?? []).map((change) => ({
                    fromPeriod: change.fromPeriod,
                    hoursPerMonth: change.hoursPerMonth,
                  }))}
                  defaultStartPeriod={
                    project.slaEnabled && project.slaStartPeriod
                      ? project.slaStartPeriod
                      : currentSlaPeriod
                  }
                  enabled={project.slaEnabled === true}
                  hoursPerMonth={project.slaHoursPerMonth ?? null}
                  projectID={String(project.id)}
                />
              </article>
            )
          })}
          {activeProjects.length === 0 && <p className="muted-copy">No active projects.</p>}
        </div>
      </section>

      <section className="panel page-stack">
        <div>
          <h2>Project rates</h2>
          <p>Reserved and exported entries can never be recalculated.</p>
        </div>
        <div className="table-wrap">
          <table className="time-table">
            <thead>
              <tr>
                <th>Project</th>
                <th>Customer</th>
                <th>Status</th>
                <th>Current rate</th>
                <th>
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {projects.docs.map((project) => (
                <tr key={project.id}>
                  <td>
                    <strong>{project.code}</strong>
                    <small>{project.name}</small>
                  </td>
                  <td>
                    {typeof project.customer === 'object'
                      ? project.customer.name
                      : project.customer}
                  </td>
                  <td>
                    <span className={`status status-${project.status}`}>{project.status}</span>
                  </td>
                  <td>{formatScaledAmount(project.hourlyRateScaled, project.currency)}</td>
                  <td className="table-action">
                    <Link href={`/app/settings/projects?project=${project.id}`}>
                      Preview recalculation
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {preview && (
        <section className="form-section page-stack" id="recalculation-preview">
          <div>
            <p className="eyebrow">Exact preview</p>
            <h2>
              {preview.projectCode} — {preview.projectName}
            </h2>
            <p>
              {preview.affectedCount} unbilled{' '}
              {preview.affectedCount === 1 ? 'entry has' : 'entries have'} a different snapshot
              rate.
            </p>
          </div>
          <dl className="detail-list">
            <div>
              <dt>Current project rate</dt>
              <dd>{formatScaledAmount(preview.currentRateScaled, preview.currency)}</dd>
            </div>
            <div>
              <dt>Affected entries</dt>
              <dd>{preview.affectedCount}</dd>
            </div>
            <div>
              <dt>Value before</dt>
              <dd>{formatScaledAmount(preview.oldValueScaled, preview.currency)}</dd>
            </div>
            <div>
              <dt>Value after</dt>
              <dd>{formatScaledAmount(preview.newValueScaled, preview.currency)}</dd>
            </div>
          </dl>
          {preview.affectedCount > 0 ? (
            <form action={recalculateProjectRatesAction} className="compact-form">
              <input name="expectedHash" type="hidden" value={preview.hash} />
              <input name="projectID" type="hidden" value={preview.projectID} />
              <label className="field">
                <span>Type RECALCULATE</span>
                <input autoComplete="off" name="confirmation" pattern="RECALCULATE" required />
              </label>
              <PendingSubmitButton className="button button-danger" pendingLabel="Recalculating…">
                Recalculate unbilled snapshots
              </PendingSubmitButton>
            </form>
          ) : (
            <div className="notice">No unbilled entries need recalculation.</div>
          )}
        </section>
      )}
    </div>
  )
}
