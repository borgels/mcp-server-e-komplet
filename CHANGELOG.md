# Changelog

## 0.2.0

From an independent review against E-Komplet's public documentation (Swagger v4 and the migration guide). There is no
sandbox; docs/e-komplet-api.md lists what the code relies on and what is still open.

- **Answers in PascalCase.** Customers, `GET /offers`, purchase invoices and `GET /purchaseinvoicelines` answer in
  PascalCase (`HasErrors`, `Data`, `NextPage`). Every answer is now read in camelCase, so a refused `create_customer` is
  no longer read as done, and `find_offers_to_follow_up` no longer answers with an empty list. Lists passed on are in
  camelCase too.
- **What an error in a 200 answer means.** A read with a non-empty `errors` or `validationErrors`, or an hour container
  with its own `hasErrors`, is an error. A change is no longer decided by `hasErrors` alone: a record in `errorObjects`
  makes it unknown (a worksheet there was created and must not be sent again; a supplier there has an unknown outcome,
  also when `hasErrors` is false), only validation errors make it refused, offers (all or nothing) are refused on any
  error, and other errors are unknown. New text `UNKNOWN_OUTCOME_TEXT`; the existing texts are unchanged.
- **The outcome as a field.** A change that ends in an error has `outcome` on the gateway result (`not_sent`,
  `refused`, `unknown`), and so has each batch row that was not carried out (`items[].outcome`). New exports
  `GatewayChangeOutcome` and `GATEWAY_CHANGE_OUTCOMES`.
- **Validation messages as data.** E-Komplet's `validationErrors` are passed on, marked as its data, at most 10 and each
  cut to 300 characters: next to our text in an answer (`ekompletText`) and after `REFUSED_TEXT` in a refusal. Its other
  error texts are still never passed on.
- **`create_project_invoice`.** When E-Komplet reports an error, the invoice may exist all the same; the project's draft
  invoices are read and given with a warning, and without drafts the error is of unknown outcome.
- **`list_my_worksheets` shows only the person's own worksheets.** The employee filter it sent is not documented and
  could be ignored, giving everyone's worksheets. The period (default this calendar year) is now read and only rows with
  the person as responsible employee are kept.
- **`update_worksheets` keeps the start date and status.** Each worksheet is read just before, and its current start
  date and status are sent unless new ones are given; a completed, closed or exported worksheet is not changed.
- **Projects by their number.** `register_hours`, `register_my_hours`, `update_hours`, `update_my_hours`,
  `create_worksheets`, `add_project_items`, `upload_project_document`, `get_project_documentation` and
  `list_project_quality_forms` (also with `metadataOnly`) take `projectNumber` instead of `projectId`. It must match
  exactly one project, or nothing is sent; the answer names the project's number and name. `projectId` is optional
  where it was required; a row gives one of the two.
- **Hour registrations from an earlier year.** A lookup by id searches every year, so `update_hours`,
  `update_my_hours` and `get_hours` find December's registrations in January.
- **Filters that filter.** Each list takes only the operators its endpoint knows, a filter needs a value except with
  IsNull and IsNotNull, and IsNull/IsNotNull send the value E-Komplet needs in `search`. `list_budgets` no longer offers
  a filter (E-Komplet ignores it). The descriptions no longer suggest filters that do not work.
- **`update_invoice_lines`** sends the line's item state and dimensions back, and says which fields E-Komplet's answer
  does not give.
- **No bank details in what is read.** `get_site_info` leaves out IBAN, SWIFT and FI details; `list_purchase_invoices`
  leaves out the supplier's account, IBAN, SWIFT and FI details.
- **Uploads.** `upload_project_document` takes photos, PDFs, office documents, text files and drawings only, a plain
  file name without a folder, and a MIME type that fits the extension.
- **`update_employee`** reads the employee and changes only the fields given: number, name and start date are optional,
  and the working hours are no longer sent back.
- **`save_contact` and `save_budget`** read the contact or budget before a change and keep what the call does not give.
  `save_budget` needs start date, end date, amount and account only for a new budget.
- **Rate limit.** A 429 without a Retry-After is no longer retried within the same minute; its text says to wait until
  the next minute.
- **New tools:** `find_customers` (customers by name, CVR or phone, with balance) and `find_suppliers` (suppliers by name,
  number, CVR or phone, never bank details), both read (#5).
- README: `update_my_hours` is one of the "my" tools, and the quick start builds from source (the package is not on npm).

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
