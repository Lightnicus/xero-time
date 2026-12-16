# User and operator guide

Project Time has one user: you. Once signed in, you can use every screen, including Payload Admin from **Advanced → Payload Admin**.

## Sign in

Sign in with your email and password. If you forget the password, use **Forgot your password?** on the sign-in page; a reset email is sent only when email delivery (Brevo) is configured. Change your display name, default timezone, or password under **Profile**. Changing the password signs out your other browser sessions.

## Record time

Choose **Add time**, a project, and a complete description. For **Hours and minutes**, select the work date/timezone and whole values. For **Start and finish**, enter both local values; the form shows current UTC offset and calculated duration and rejects ambiguous/nonexistent DST times. Entries are completed work only—V1 has no timer. Change the profile timezone to alter future defaults; existing entries retain their snapshot.

Unbilled entries can be edited, duplicated, or deleted. Reserved or exported entries are locked and show why; you can open the export from the entry. To change locked time, release it from its export first.

## Customers, projects, and rates

Create local customers and projects in Payload Admin. Customer currency and project currency must match. Use **Customer billing** to search for a Xero contact, import it, link a local customer, or explicitly create one. Mapping is never inferred from a name. Changing a mapping asks you to confirm that historical invoices keep their original contact. Linked contacts are re-checked against Xero automatically each day (and right after a reconnect); **Refresh from Xero** does it immediately. After refreshing Xero reference data, use **Project billing** to select an active Xero sales item for every billable project; that item fills Xero's Item column on future invoice lines. A project rate change affects new entries; use **Project billing** to preview and confirm a recalculation of unbilled snapshots only. Moving a project to another customer moves its unbilled time with it; reserved and invoiced time stays with the customer it was billed to. Creating a Xero contact twice in quick succession is refused, and a retry after an uncertain result links the contact Xero already created instead of making a second one.

## Billing and export

On the **Billing queue**, filter eligible and blocked time, select rows, a page, all matching, or all uninvoiced time, and review exact counts, minutes, value, and invoice groups. Preview always shows every one-entry/one-line description, quantity, rate, tax, total, dates, contact, currency, and reference. Confirmation rejects changed data.

Background returns after durable dispatch. **Wait for Xero** uses the same job and may continue in background. Export detail shows state/history and supports safe cancel, status refresh, guided Xero recovery, or a linked replacement. For a verified app-created Xero DRAFT, you can delete the exact draft and atomically release all mapped time back to unbilled. A draft that does not match the saved export remains locked; the page explains how to resolve it in Xero and check again. Mapping/configuration blockers must be corrected and previewed again. Line amounts and tax are rounded to cents on each line, as Xero does, so preview totals match the invoice in Xero; for tax-inclusive invoices the subtotal excludes tax. If Xero keeps failing, an export stops after 8 automatic retries in a row (waiting for a reconnect does not count), keeps its time reserved, and shows **Request recovery** once you have fixed the cause.

You can release an invoice only after Xero confirms it is deleted or voided. The full invoice's entries return to the normal queue and replacement preserves lineage.

## Monthly SLA invoices

A project can have a monthly SLA: a set number of hours each month, charged at the project rate and billed in advance. Turn it on under **Settings → Project billing → Monthly SLAs**: tick **Charge a monthly SLA for this project**, enter the hours per month (for example 10 or 7.5) and the first month, and save.

On the 1st of each month (in the business timezone from Business Settings) the app prepares that month's charge, for example “SLA – March 2027 (10 hours)” at 10 × the project rate. If the first month is earlier than the current month, the missing months are prepared straight away (at most the latest 12). The charge waits at the top of the **Billing queue** under **SLA invoices**. **Create invoice in Xero** creates it as its own draft invoice in Xero, dated the 1st of its month, using the project's Xero item, account, tax and the customer's invoice reference, through the same checks as any other export. If something blocks it (for example an unmapped contact), the row lists the fix instead. When email delivery is configured, you also get an email when charges are prepared (“SLA invoice ready”), listing each project, month, hours and amount before tax, with a link to **SLA invoices**. Each charge is announced once. The email goes to the notification email under **Business Settings → Notifications** in Payload Admin, or to your sign-in email when that is empty; Xero reconnect alerts go to the same place.

The charge is also an ordinary line in the queue below, so it can go on a combined invoice instead if you select it with other time. Time you log on an SLA project is billed separately, as usual. SLA charges are not worked time, so they do not appear on the time screens or in time totals, and they cannot be edited. **Skip this month…** deletes an unbilled charge, and that month is not prepared again. A rate recalculation includes unbilled SLA charges. Changing the hours applies from the next month prepared. Turning an SLA off stops new charges; when you turn it back on, choose the month to start from.

To change the hours on a schedule, use **Add hours change**: from that month on, the charge uses the new hours until the next change. For example, 8 hours from January 2027 with a change to 4 hours from April 2027 charges 8 hours for January to March and 4 hours every month after that. A change to 0 hours stops the SLA from that month. Each change must start after the first month.

## Agent access to the live app

Payload API keys let a trusted agent apply settings you ask for (for example an SLA schedule) on the live app. In Payload Admin open **Users**, open your user, tick **Enable API Key**, save, and copy the key. Requests that send `Authorization: users API-Key <key>` to the REST API (`/api/...`) act as your user, with full access, and are recorded in the audit log as you. To revoke the key, untick **Enable API Key** (or generate a new key) and save.

## When the Xero connection stops working

Xero can stop accepting the saved connection: someone disconnects the app from Xero's Connected Apps page, the Xero user who connected it loses access, the connection goes unused for 60 days, or the accounting app's client secret is regenerated. When that happens, the connection shows **Action required**, every page shows a banner saying Xero needs to be reconnected, and you get one email about it (when email delivery is configured). The connection is checked every day, even while processing is paused, so leaving the app idle does not let it lapse.

Nothing is lost. Exports that were waiting to go to Xero show **Waiting for Xero to be reconnected**, keep their time reserved, and resume automatically once Xero is reconnected. New exports are blocked with a **Reconnect Xero** setup issue until then.

Fix it from **Settings → Xero accounting**, which explains the cause and the steps:

1. If Xero rejected the client ID or secret, generate a new secret for the accounting app in the Xero developer portal and save it under **Accounting OAuth application**.
2. Sign in to Xero as a user who can create invoices in the pinned organisation. It does not have to be the Xero user who connected it before.
3. Select **Reconnect Xero** and choose the same organisation in Xero.
