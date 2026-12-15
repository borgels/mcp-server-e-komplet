# E-Komplet's API: what the server relies on, and what is still open

The server is built from E-Komplet's public documentation of its external API v4 (the Swagger description and the
migration guide from V3 to V4 on externalaccessapi.e-komplet.dk). There is no sandbox behind the tests: they run against
mocks that follow the documentation. This page lists what the code relies on, and the questions only a sandbox can
answer.

## What the code relies on

- **Case.** Most endpoints answer in camelCase. All `/debtors` endpoints, `GET /offers` and `GET /offers/{id}`, all
  `/purchaseorders` endpoints and `GET /purchaseinvoicelines` answer in PascalCase, in the envelope and in the rows.
  Every answer is read in camelCase (`camelKeys` in `src/ekomplet/api.ts`).
- **Errors in a 200 answer.** A read is an error when it has `hasErrors: true`, a non-empty `errors` or
  `validationErrors`, at the top or in the container in `data` (hour registrations). A change is refused, unknown or
  passed on with a warning as `writeAnswer` describes: `hasErrors` reflects only `errorMessages` and `validationErrors`,
  so a refused supplier can sit in `errorObjects` with `hasErrors: false`; a worksheet in `errorObjects` was created and
  must not be sent again; offers, offer lines and offer texts are all or nothing.
- **A project invoice with an error.** When the creator cannot be set, or the invoice cannot be read after it was made,
  `POST /invoices/project` answers with an error, yet the invoice exists. The tool then reads the project's draft
  invoices (`GET /invoices` with `searchAttribute=ProjectReference`) and gives them.
- **Hour registrations by id.** `POST /fitterhours/query` searches 1 January to 31 December of the current year when no
  dates are sent. A lookup by id sends 2000-01-01 to 2099-12-31, so last year's registrations are found.
- **Worksheets.** `PATCH /worksheets` takes `startDate` and `status` as non-nullable, and a status change needs the
  worksheet's current start date. Both are read just before and always sent. Only 0, 1 and 2 (not started, in
  progress, partially completed) can be set; a completed, closed or exported worksheet is not changed.
- **The person's worksheets.** The search fields of `GET /worksheets` are not documented, and a field an endpoint does
  not know is ignored (every row comes back). `list_my_worksheets` reads the period and keeps the rows whose
  `responsibleFitterID` is the person's employee.
- **Filters.** The operators each list takes are in `OPERATORS` (`src/ekomplet/api.ts`). A filter is applied only when
  both `searchAttribute` and `search` are sent, so IsNull and IsNotNull send a placeholder in `search`, except on sales
  invoices, which take them without one. `GET /budgets` ignores its search parameters, so `list_budgets` has no filter.
- **Rate limit.** Counted per key and minute, across V3 and V4; a 429 has an empty body. Wait until the next minute.
- **Invoice lines.** The read model of an invoice line is not the body of `PUT /invoiceLines`. The update sends back
  every field the read model has (text, quantity, price, cost, unit, item number, account, date, `itemStateID` and the
  three dimensions). VAT type, EAN, ordering, catalog and catalog item group are not in the read model.

## Open questions (to try in a sandbox)

- **Hour registration date.** The Swagger description says `HourRegistrationDTO.date` "is serialised as `dd-MM-yy`".
  The server sends `YYYY-MM-DDT00:00:00`, as for E-Komplet's other dates, and the request bodies are documented as
  unchanged from V3. Whether E-Komplet reads both forms is not known.
- **Hour category and rate.** `fitterCategoryID` and `hourRate` are not nullable in `HourRegistrationDTO`. The server
  leaves them out when they are not given (`register_my_hours` never sends a rate). Whether E-Komplet then takes the
  employee's category and the project's rate, or writes 0, is not known.
- **Invoice line fields not in the read model.** Whether `PUT /invoiceLines` clears VAT type, EAN, ordering and the
  catalog ids when they are left out, and which of `discount` and `saleDiscount` holds the line's discount. Until this is
  tried, `update_invoice_lines` says so in its description and refuses a line with a discount unless `saleDiscount` is
  given.
- **Contacts.** `GET /associatedpeople/{id}` gives name, phone and email only. Whether `POST /associatedpeople` clears
  the role (description), EAN and address when an update leaves them out.
- **IsNull with a placeholder.** Whether every endpoint that takes IsNull accepts the placeholder `null` in `search`
  (purchase invoice lines document that the value is ignored).
- **Creditor rows.** The row form of `GET /creditors` is not documented; `find_suppliers` reads the usual names (`id`,
  `name`, `cvr`, `phone`, `email`, `wholesalerNumber`).
