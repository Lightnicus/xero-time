import { expect, test } from '@playwright/test'

import {
  cleanupTestUser,
  enableTestUserAPIKey,
  seedBillingAppFixture,
  testUser,
} from '../helpers/seedUser'

const signIn = async (page: import('@playwright/test').Page): Promise<void> => {
  await page.goto('/login')
  await page.getByLabel('Email address').fill(testUser.email)
  await page.getByLabel('Password').fill(testUser.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page).toHaveURL(/\/app$/)
}

const expectSelectionSummary = async (
  page: import('@playwright/test').Page,
  expected: string,
): Promise<void> => {
  await expect(page.locator('.billing-scope-summary strong')).toHaveText(expected)
}

const expectPreviewValues = async (
  page: import('@playwright/test').Page,
  expected: readonly string[],
): Promise<void> => {
  const values = page.getByRole('region', { name: 'Preview values' })
  for (const value of expected) {
    await expect(values.getByText(value, { exact: true })).toBeVisible()
  }
  await expect(values.getByText(/NZD [\d,]+\.\d{3,}/)).toHaveCount(0)
}

const reserveCurrentPreview = async (page: import('@playwright/test').Page): Promise<void> => {
  await page.getByRole('checkbox', { name: /I reviewed every invoice header/ }).check()
  await page.getByRole('button', { name: 'Create draft invoices' }).click()
  await expect(page).toHaveURL(/\/app\/billing\/exports\?batch=.*status=created/)
  await expect(page.getByRole('status')).toContainText('created')
}

const openAndCancelOnlyExport = async (
  page: import('@playwright/test').Page,
  expectedReference: string,
): Promise<void> => {
  const exportRow = page.locator('tbody tr').first()
  await exportRow.getByRole('link').first().click()
  await expect(page.getByRole('heading', { name: expectedReference, exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Mapped invoice lines' })).toBeVisible()
  await expect(page.getByText('TIME — Professional services').first()).toBeVisible()
  const cancelSection = page.locator('section').filter({
    has: page.getByRole('heading', { name: 'Cancel before send', exact: true }),
  })
  await expect(cancelSection.getByLabel('Reason', { exact: true })).toHaveCount(0)
  await expect(cancelSection.locator('[name="reason"]')).toHaveCount(0)
  await cancelSection.getByRole('button', { name: 'Cancel export' }).click()
  await expect(page).toHaveURL(/status=cancelled/)
  await expect(page.getByRole('status')).toContainText('cancelled')
}

test.describe.serial('Billing application', () => {
  test.setTimeout(90_000)

  test.beforeAll(async () => {
    await seedBillingAppFixture()
  })

  test.afterAll(async () => {
    await cleanupTestUser()
  })

  test('sets Xero invoice defaults in the frontend', async ({ page }) => {
    await signIn(page)
    await page.goto('/app/settings/billing')

    await expect(page.getByRole('heading', { name: 'Invoice defaults', exact: true })).toBeVisible()
    await expect(page.getByLabel('Revenue account')).toHaveValue('200')
    await expect(page.getByLabel('Tax type')).toHaveValue('OUTPUT2')
    await expect(page.getByRole('option', { name: '200 — Sales' })).toBeAttached()
    await expect(page.getByRole('option', { name: 'GST on Income — OUTPUT2 (15%)' })).toBeAttached()

    await page.getByRole('button', { name: 'Save invoice defaults' }).click()

    await expect(page).toHaveURL(/\/app\/settings\/billing\?saved=1$/)
    await expect(page.getByRole('status')).toContainText('Invoice defaults saved.')
  })

  test('shows the customer reference code and next sequence in the frontend', async ({ page }) => {
    await signIn(page)
    await page.goto('/app/settings/customers')

    const customerReference = page
      .locator('[id^="customer-reference-"]')
      .filter({ hasText: 'Billable E2E Customer' })
    await expect(customerReference.getByLabel('Customer reference code')).toHaveValue(
      'E2E-CUSTOMER',
    )
    await expect(customerReference).toContainText('Next reference: E2E-CUSTOMER-0001')
    await customerReference.getByRole('button', { name: 'Save invoice reference' }).click()
    await expect(page).toHaveURL(/reference=saved/)
    await expect(page.getByRole('status')).toContainText('Invoice reference settings saved')
  })

  test('lays out a linked customer readably at phone width', async ({ page }, testInfo) => {
    await page.setViewportSize({ height: 844, width: 390 })
    await signIn(page)
    await page.goto('/app/settings/customers')

    const row = page.locator('.mapping-row').filter({ hasText: 'Billable E2E Customer' }).last()
    await expect(row.getByText('Linked', { exact: true })).toBeVisible()
    await expect(row.getByText(/^Checked /)).toBeVisible()
    const details = await row.locator('.mapping-row-details').boundingBox()
    const button = await row.getByRole('button', { name: 'Refresh from Xero' }).boundingBox()
    expect(details && button).toBeTruthy()
    // The button sits below the details instead of squeezing them into a narrow column.
    expect(button!.y).toBeGreaterThanOrEqual(details!.y + details!.height - 1)
    expect(details!.width).toBeGreaterThan(250)
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    )
    expect(overflow).toBeLessThanOrEqual(0)
    await row.screenshot({ path: testInfo.outputPath('customer-row-390.png') })
  })

  test('previews and confirms a recalculation of unbilled project rates', async ({ page }) => {
    await signIn(page)
    await page.goto('/app/settings/projects')

    const projectRow = page.getByRole('row').filter({ hasText: 'E2E-BILL' })
    await expect(projectRow.getByRole('cell', { name: 'NZD 200.01', exact: true })).toBeVisible()
    await projectRow.getByRole('link', { name: 'Preview recalculation' }).click()
    await expect(
      page.getByRole('heading', { name: 'E2E-BILL — Browser Billing Project' }),
    ).toBeVisible()
    await expect(page.getByText('2 unbilled entries have a different snapshot rate.')).toBeVisible()

    await expect(page.locator('#recalculation-preview').getByLabel(/reason/i)).toHaveCount(0)
    await page.getByLabel('Type RECALCULATE').fill('RECALCULATE')
    await page.getByRole('button', { name: 'Recalculate unbilled snapshots' }).click()

    await expect(page).toHaveURL(/updated=2/)
    await expect(page.getByRole('status')).toContainText('Updated 2 unbilled time entries.')
  })

  test('keeps the billing decision operable without horizontal overflow at 390px', async ({
    page,
  }) => {
    await signIn(page)
    await page.setViewportSize({ height: 844, width: 390 })
    await page.goto('/app/billing')

    await expect(page.getByLabel('Invoice date')).toHaveCount(1)
    await expect(page.getByRole('button', { name: 'Review draft invoices' })).toHaveCount(1)
    await expect(page.getByRole('checkbox', { name: /^Select Billing/ })).toHaveCount(2)
    const pageWidth = await page.locator('html').evaluate((element) => ({
      client: element.clientWidth,
      scroll: element.scrollWidth,
    }))
    expect(pageWidth.scroll).toBeLessThanOrEqual(pageWidth.client)

    const reviewAction = page.getByRole('button', { name: 'Review draft invoices' })
    const reviewActionBox = await reviewAction.boundingBox()
    expect(reviewActionBox).not.toBeNull()
    expect(reviewActionBox?.y ?? Number.POSITIVE_INFINITY).toBeLessThan(844 * 2)

    const implementationRow = page.getByRole('checkbox', {
      name: 'Select Billing implementation review',
    })
    await implementationRow.uncheck()
    await expect(implementationRow).not.toBeChecked()
    await page.getByRole('radio', { name: /^All matching filters/ }).check()
    await expectSelectionSummary(page, '1 entry · 1h 15m · NZD 250.01 · 1 draft invoice')
  })

  test('previews, reserves, and safely cancels every unified billing scope', async ({
    context,
    page,
  }) => {
    await signIn(page)
    await page.goto('/app/billing')

    await expect(page.getByRole('heading', { name: 'Billing queue' })).toBeVisible()
    await expect(page.getByRole('checkbox', { name: /^Select Billing/ })).toHaveCount(2)
    await expect(page.getByLabel('Invoice date')).toHaveCount(1)
    await expect(page.getByRole('button', { name: 'Review draft invoices' })).toHaveCount(1)
    const selectionSummary = page.locator('.billing-scope-summary')
    await expect(selectionSummary.locator('strong')).toHaveText(
      '2 entries · 2h 0m · NZD 400.01 · 1 draft invoice',
    )
    await page.getByRole('button', { name: 'Clear visible' }).click()
    await expect(selectionSummary.locator('strong')).toHaveText(
      '0 entries · 0h 0m · No value selected · 0 draft invoices',
    )
    await expect(page.getByText('Select at least one row to review.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Review draft invoices' })).toBeDisabled()
    await page.getByRole('button', { name: 'Select visible' }).click()
    await page.getByRole('checkbox', { name: 'Select Billing implementation review' }).uncheck()
    await expect(selectionSummary.locator('strong')).toHaveText(
      '1 entry · 1h 15m · NZD 250.01 · 1 draft invoice',
    )
    await page.getByRole('button', { name: 'Review draft invoices' }).click()

    await expect(page.getByRole('heading', { name: 'Review 1 draft invoice' })).toBeVisible()
    await expect(page.getByText('2026-07-18 · E2E-BILL · Billing discovery workshop')).toBeVisible()
    await expect(page.getByText('Billing implementation review')).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Preview summary' })).toContainText('1h 15m')
    await expectPreviewValues(page, ['NZD 250.01', 'NZD 37.50', 'NZD 287.51'])
    await expect(page.getByText('E2E-CUSTOMER-0001', { exact: true })).toBeVisible()
    await expect(page.getByText('TIME — Professional services')).toBeVisible()

    const unreservedPreviewURL = page.url()
    await page.getByRole('link', { name: 'Cancel preview' }).click()
    await expect(page).toHaveURL(/\/app\/billing$/)
    await expect(page.getByRole('checkbox', { name: /^Select Billing/ })).toHaveCount(2)
    await page.goto(unreservedPreviewURL)
    await expect(page.getByRole('heading', { name: 'Review 1 draft invoice' })).toBeVisible()

    await reserveCurrentPreview(page)
    await openAndCancelOnlyExport(page, 'E2E-CUSTOMER-0001')

    await page.goto('/app/billing')
    await expect(page.getByRole('checkbox', { name: /^Select Billing/ })).toHaveCount(2)
    await page.getByRole('radio', { name: /^All matching filters/ }).check()
    await expect(selectionSummary.locator('strong')).toHaveText(
      '2 entries · 2h 0m · NZD 400.01 · 1 draft invoice',
    )
    await page.getByRole('checkbox', { name: 'Select Billing implementation review' }).uncheck()
    await expect(selectionSummary.locator('strong')).toHaveText(
      '1 entry · 1h 15m · NZD 250.01 · 1 draft invoice',
    )
    await page.getByRole('button', { name: 'Review draft invoices' }).click()

    await expect(page.getByRole('heading', { name: 'Review 1 draft invoice' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Preview summary' })).toContainText('1h 15m')
    await expectPreviewValues(page, ['NZD 250.01', 'NZD 37.50', 'NZD 287.51'])
    await expect(page.getByText('2026-07-18 · E2E-BILL · Billing discovery workshop')).toBeVisible()
    await expect(page.getByText(/Billing implementation review/)).toHaveCount(0)
    await expect(page.getByText('E2E-CUSTOMER-0002', { exact: true })).toBeVisible()

    await reserveCurrentPreview(page)
    await openAndCancelOnlyExport(page, 'E2E-CUSTOMER-0002')

    await page.goto('/app/billing?dateFrom=2026-07-19')
    await expect(page.getByRole('checkbox', { name: /^Select Billing/ })).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Eligible billing summary' })).toContainText(
      '0 entries',
    )
    await page.getByRole('radio', { name: /^All uninvoiced/ }).check()
    await expectSelectionSummary(page, '2 entries · 2h 0m · NZD 400.01 · 1 draft invoice')
    await expect(page.getByRole('button', { name: 'Review draft invoices' })).toBeEnabled()
    await page.getByRole('button', { name: 'Review draft invoices' }).click()

    await expect(page.getByRole('heading', { name: 'Review 1 draft invoice' })).toBeVisible()
    await expect(page.getByRole('region', { name: 'Preview summary' })).toContainText('2h 0m')
    await expectPreviewValues(page, ['NZD 400.01', 'NZD 60.00', 'NZD 460.01'])
    await expect(page.getByText('2026-07-18 · E2E-BILL · Billing discovery workshop')).toBeVisible()
    await expect(
      page.getByText('2026-07-18 · E2E-BILL · Billing implementation review'),
    ).toBeVisible()
    await expect(page.getByText('E2E-CUSTOMER-0003', { exact: true })).toBeVisible()

    await reserveCurrentPreview(page)
    await openAndCancelOnlyExport(page, 'E2E-CUSTOMER-0003')

    await page.goto('/app/billing')
    await expect(page.getByRole('checkbox', { name: /^Select Billing/ })).toHaveCount(2)
    await page.getByRole('checkbox', { name: 'Select Billing implementation review' }).uncheck()
    await page.getByRole('button', { name: 'Review draft invoices' }).click()
    await expect(page.getByRole('heading', { name: 'Review 1 draft invoice' })).toBeVisible()

    const sourceHref = await page
      .getByRole('link', { name: '2026-07-18', exact: true })
      .first()
      .getAttribute('href')
    expect(sourceHref).toMatch(/^\/app\/time\/.+\/edit$/)
    const editor = await context.newPage()
    await editor.goto(sourceHref as string)
    await editor
      .getByLabel('Description')
      .fill('Billing discovery workshop revised for stale preview')
    await expect(editor.getByRole('textbox', { name: 'Reason', exact: true })).toHaveCount(0)
    await editor.getByRole('button', { name: 'Save changes' }).click()
    await expect(editor).toHaveURL(/\/app\?updated=1$/)
    await editor.close()

    await page.getByRole('checkbox', { name: /I reviewed every invoice header/ }).check()
    await page.getByRole('button', { name: 'Create draft invoices' }).click()
    await expect(page).toHaveURL(/status=stale-or-failed/)
    await expect(page.getByRole('main').getByRole('alert')).toContainText(
      'previous confirmation was stale',
    )
    await expect(
      page.getByText(
        '2026-07-18 · E2E-BILL · Billing discovery workshop revised for stale preview',
      ),
    ).toBeVisible()
    await page.getByRole('link', { name: 'Cancel preview' }).click()
    await expect(page.getByRole('checkbox', { name: /^Select Billing/ })).toHaveCount(2)
  })

  test('prepares a monthly SLA charge and creates its invoice with one click', async ({ page }) => {
    await signIn(page)
    await page.goto('/app/settings/projects#sla')

    const slaRow = page.locator('#sla .mapping-row').filter({ hasText: 'E2E-BILL' })
    await expect(slaRow).toContainText('No SLA')
    await slaRow.getByRole('checkbox', { name: 'Charge a monthly SLA for this project' }).check()
    await slaRow.getByLabel('Hours per month').fill('10')
    const firstMonth = await slaRow.getByLabel('First month').inputValue()
    expect(firstMonth).toMatch(/^\d{4}-\d{2}$/)
    await slaRow.getByRole('button', { name: 'Save SLA' }).click()

    await expect(page.getByRole('status')).toContainText('SLA settings saved for E2E-BILL')
    const savedRow = page.locator('#sla .mapping-row').filter({ hasText: 'E2E-BILL' })
    await expect(savedRow).toContainText('10 hours × NZD 200.01/h = NZD 2,000.05 per month')

    await page.goto('/app/billing')
    const slaPanel = page.getByRole('region', { name: 'SLA invoices' })
    await expect(slaPanel.getByRole('heading', { name: /E2E-BILL/ })).toBeVisible()
    await expect(slaPanel).toContainText(`invoice dated ${firstMonth}-01`)
    await expect(slaPanel).toContainText('NZD 2,000.05 before tax')
    // The charge is not worked time, but it is a billable line like any other in the queue.
    await expect(page.getByRole('checkbox', { name: /^Select SLA – / })).toHaveCount(1)

    await slaPanel.getByRole('button', { name: 'Create invoice in Xero' }).click()
    await expect(page).toHaveURL(/\/app\/billing\/exports\?batch=.*status=created/)

    const exportRow = page.locator('tbody tr').first()
    await exportRow.getByRole('link').first().click()
    await expect(page.getByText(/SLA – .+ \(10 hours\)/).first()).toBeVisible()
    const cancelSection = page.locator('section').filter({
      has: page.getByRole('heading', { name: 'Cancel before send', exact: true }),
    })
    await cancelSection.getByRole('button', { name: 'Cancel export' }).click()
    await expect(page).toHaveURL(/status=cancelled/)

    await page.goto('/app/billing')
    await expect(slaPanel.getByRole('button', { name: 'Create invoice in Xero' })).toBeVisible()
    await slaPanel.getByText('Skip this month…').click()
    await slaPanel.getByRole('button', { name: /^Skip / }).click()
    await expect(page).toHaveURL(/status=sla-skipped/)
    await expect(slaPanel).toContainText('All SLA invoices are up to date.')
    await expect(page.getByRole('checkbox', { name: /^Select SLA – / })).toHaveCount(0)
  })

  test('applies an SLA hours schedule through the REST API with a user API key', async ({
    page,
    request,
  }) => {
    const apiKey = 'e2e-agent-key-0f5d2c7a-1b3e-4c8f-9a6d'
    await enableTestUserAPIKey(apiKey)
    const headers = { Authorization: `users API-Key ${apiKey}` }

    expect((await request.get('/api/projects?where[code][equals]=E2E-BILL')).status()).toBe(403)
    const found = await request.get('/api/projects?where[code][equals]=E2E-BILL&depth=0', {
      headers,
    })
    expect(found.ok()).toBe(true)
    const projectID = ((await found.json()) as { docs: { id: string }[] }).docs[0]?.id
    expect(projectID).toBeTruthy()

    const updated = await request.patch(`/api/projects/${projectID}?depth=0`, {
      data: {
        slaEnabled: true,
        slaHoursChanges: [{ fromPeriod: '2099-04', hoursPerMonth: 4 }],
        slaHoursPerMonth: 8,
        slaStartPeriod: '2099-01',
      },
      headers,
    })
    expect(updated.ok()).toBe(true)
    expect(((await updated.json()) as { doc: Record<string, unknown> }).doc).toMatchObject({
      slaHoursChanges: [{ fromPeriod: '2099-04', hoursPerMonth: 4 }],
      slaHoursPerMonth: 8,
      slaStartPeriod: '2099-01',
    })

    await signIn(page)
    await page.goto('/app/settings/projects#sla')
    const row = page.locator('#sla .mapping-row').filter({ hasText: 'E2E-BILL' })
    await expect(row).toContainText('8 hours × NZD 200.01/h = NZD 1,600.04 per month before tax')
    await expect(row).toContainText(', then 4 hours from April 2099')
    await expect(row.getByLabel('Hours change 1: from month')).toHaveValue('2099-04')
    await expect(row.getByLabel('Hours change 1: hours per month')).toHaveValue('4')

    await row.getByRole('button', { name: 'Add hours change' }).click()
    await row.getByLabel('Hours change 2: from month').fill('2099-07')
    await row.getByLabel('Hours change 2: hours per month').fill('0')
    await row.getByRole('button', { name: 'Save SLA' }).click()
    await expect(page.getByRole('status')).toContainText('SLA settings saved for E2E-BILL')
    await expect(page.locator('#sla .mapping-row').filter({ hasText: 'E2E-BILL' })).toContainText(
      ', then 4 hours from April 2099, then stops from July 2099',
    )
  })
})
