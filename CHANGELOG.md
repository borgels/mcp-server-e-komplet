# Changelog

## 0.1.2

- Every read E-Komplet answers with HTTP 200 and `hasErrors: true` is an error, whatever data is next to the flag (#11). No summary is built on it, so `list_my_hours` and the other overviews never answer "0 hours" or "nothing overdue" when E-Komplet reported a failure. A change that reads just before stops, and its row is `failed` with nothing sent. The same holds for the project documentation file: a JSON answer with `hasErrors` on the file path is an error, never passed on as the file.

## 0.1.1

- `get_site_info` takes an answer with `hasErrors` as an error, also when it has data, so a refused key is never read as a working one (#11).

## 0.1.0

- First version, for E-Komplet's external API v4 (`apikey` and `sitename` headers).
- 84 tools: 48 that read (site and setup lists, projects with budget, expected values and a fixed-form economy summary, documentation, worksheets, calendar, hours with sums per employee or project and missing hours, employees, customers, suppliers, contacts, addresses, sales invoices and lines, offers with lines, states, texts and PDF, purchase invoices and lines, accounts, ledger entries, budgets, subscriptions, item catalogs, standard lines, quality forms and reports, and overviews of projects over their budget hours, overdue invoices and offers to follow up) and 36 that change (projects, project items, documents and budgets, worksheets and their statuses, hours, employees, customers, suppliers, contacts, draft invoices and their lines, offers and their lines and texts, financial budgets, departments, carriers and purposes, cost codes, units and user roles).
- The person's own worksheets and hours (`list_my_worksheets`, `list_my_hours`, `register_my_hours`, `update_my_hours`) go through the active employee with the verified email in `actAs`; without one the call is refused.
- An invoice or an invoice line is deleted or changed only while the invoice is a draft, checked just before.
- An hour registration, an invoice line, an offer line and a project budget are read just before a change, and only the fields given change.
- `create_supplier` takes no bank details; `update_employee` keeps salary, user and planning fields.
- Errors E-Komplet reports in a 200 answer (`hasErrors`, `errorMessage`, `validationErrors`) are errors, or a warning when part was done, without the vendor's text.
- Built from the shared template (key admission, per-instance redaction, policy, audit, batch, business functions).
