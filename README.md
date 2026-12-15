# mcp-server-e-komplet

A [Model Context Protocol](https://modelcontextprotocol.io) server for [E-Komplet](https://e-komplet.dk), the Danish project and business system for electricians, plumbers and other trades. It lets an MCP client (Claude or any other MCP-capable assistant) work with projects (sager), worksheets, hours, offers, invoices, purchases and the books through E-Komplet's external API v4, and, when enabled, make changes there.

> This is an independent, unofficial project. It is not developed, endorsed or supported by E-Komplet.

- Read-only by default; writes are opt-in per instance.
- One set of upstream credentials per server instance; the server does no per-user authorization itself (see [Security model](#security-model)).
- Two transports: stdio for local clients, stateless streamable HTTP for containers and gateways.
- Embeddable: the `./gateway` export exposes the same tools, validation, policy and audit to a host application.

## Authentication

E-Komplet's external API takes an API key and the name of the customer's site (`sitename`) on every request. A user with the role Ledelse, Administrator or Bogholder creates the key in E-Komplet, chooses per data area whether it may read, create, change or delete, and gives it an expiry date ([E-Komplet: adgang til API](https://e-komplet.dk/wikiekomplet/adgang-til-api/)). Give the key only the areas the people using it need. The API has no users of its own, so every call runs with the rights of the key.

The "my" tools (`list_my_worksheets`, `list_my_hours`, `register_my_hours`, `update_my_hours`) need a person: a host passes the verified email in `actAs`, and the server finds the one active employee (montør) in E-Komplet with that email. Without one, or when no active employee has it, the call is refused and nothing is sent. Every other tool, reads and changes alike, goes as the key.

## E-Komplet's official MCP server

E-Komplet has no MCP server of its own, and none from the community was found (searched December 2026).

## Tools

Lists are read one page at a time (`page`, `pageSize` up to 1,000) and most take a period (`fromDate`, `toDate`) and a filter on one field (`filter: { field, operator, value }`), as the API does. Each list takes only the operators its endpoint knows (all 14 on projects and sales invoices; Equals to LessThanOrEqual on worksheets, offers and purchase invoices; those and IsNull/IsNotNull on purchase invoice lines; nine on ledger entries), and a filter needs a value except with IsNull and IsNotNull: E-Komplet silently ignores an unknown operator or a filter without a value and answers with every row. Budgets cannot be filtered on a field.

Tools that change something on a project (`register_hours`, `register_my_hours`, `update_hours`, `update_my_hours`, `create_worksheets`, `add_project_items`, `upload_project_document`) and `get_project_documentation` and `list_project_quality_forms` take the project number people use (`projectNumber`) instead of the id. It must match exactly one project, or nothing is sent; the answer names the project's number and name.

| Tool | Purpose |
|---|---|
| `ekomplet_get_site_info` | The company on this E-Komplet site: name, CVR, address and contact details. The logo and the company's bank details are left out. |
| `ekomplet_list_setup` | Read one of the site's setup lists, or one entry by id: project groups, price groups, profit groups (avancegrupper), employee categories (montørkategorier), cost codes (arter), cost code templates, sum cost codes (sumarter), departments, carriers (bærere), purposes (formål), financial years, calendar categories, worksheet status templates, roles, or the kinds of deleted records. |
| `ekomplet_get_user_roles` | The roles one E-Komplet user has. |
| `ekomplet_list_projects` | Projects (sager), all kinds, closed and work in progress included, one page at a time. |
| `ekomplet_get_project` | One project by id, with its budget, expected values, cost codes, address, contact and the ids of its worksheets, invoices, purchase invoices and quality forms. |
| `ekomplet_get_project_notes` | A project's notes, with who wrote them and whether employees can see them. |
| `ekomplet_get_project_budget` | A project's budget (cost and sales, salary and sales budget lines) and its latest expected values (forventede værdier), optionally with the history of the expected values. |
| `ekomplet_get_project_economy` | One project's economy in a fixed form: budget hours against registered hours (and how many are not billed yet), expected turnover, purchases and labour, cost and sales budget, coverage (dækningsgrad), and how many invoices, purchase invoices and worksheets it has. |
| `ekomplet_find_projects_over_budget` | Open projects whose registered hours have reached a share of their budget hours (default 100 %), most over first: for "which projects are over the hours?". |
| `ekomplet_get_project_documentation` | The project's documentation as one file (base64), as E-Komplet gives it, by project id or project number. |
| `ekomplet_list_deleted` | Projects or hour registrations deleted in E-Komplet in a period: for keeping a report or another system in step. |
| `ekomplet_list_worksheets` | Worksheets (arbejdssedler: the jobs and service visits on projects), one page at a time, with status, employee, work address and contact. |
| `ekomplet_get_worksheet` | One worksheet, optionally with its secondary statuses (the yes/no marks the site has set up). |
| `ekomplet_list_my_worksheets` | The person's own worksheets: those where they are the responsible employee, in a period (default this calendar year, not the financial year; for a financial year give its dates from ekomplet_list_setup financial_years). The server reads the period and keeps only the person's own rows. |
| `ekomplet_list_calendar_events` | Calendar events (planned visits and appointments) in a period, one page at a time, or one event by id. |
| `ekomplet_list_hours` | Hour registrations in a period (default this calendar year, not the financial year; for a financial year give its dates from ekomplet_list_setup financial_years), one page at a time: employee, project, category, hours, approval, cost codes and costs. |
| `ekomplet_get_hours` | Hour registrations by id (up to 200; every year is searched), or by free text in a period. |
| `ekomplet_summarize_hours` | Hours in a period added up per employee or per project, largest first, with how many are not approved yet. |
| `ekomplet_find_missing_hours` | Employees in planning (or in the week overview) whose registered hours in a period are under a minimum, fewest first: for "who has not handed in their hours for week 48?". |
| `ekomplet_list_my_hours` | The person's own hour registrations in a period: each registration (id, day, project, hours, note, approved) and the sum per project. |
| `ekomplet_list_employees` | Employees (montører and others) with number, contact, position, start and end date, and whether they are in planning; or one by id. |
| `ekomplet_list_customers` | Customers (debitorer), one page at a time; or one by id or by customer number. |
| `ekomplet_list_suppliers` | Suppliers (kreditorer, also wholesalers and subcontractors), one page at a time with free text; or one by id. |
| `ekomplet_find_customers` | Find customers by part of their name, their CVR number or their phone number, in a fixed form: id, customer number, name, CVR, phone, email, balance and whether they are blocked. |
| `ekomplet_find_suppliers` | Find suppliers by part of their name or number, their CVR number or their phone number, in a fixed form: id, number, name, CVR, phone and email; never bank details. |
| `ekomplet_list_contacts` | Contact people: of a customer, a project or a worksheet, one by id, or all. |
| `ekomplet_list_addresses` | Addresses: of a customer, a supplier, a project or a worksheet, one by id, or all. |
| `ekomplet_list_invoices` | Sales invoices, credit notes, on-account (aconto) and final invoices, drafts (fakturagrundlag) included, one page at a time: amounts, due date, payment status (Ikke betalt, Delvist betalt, Betalt), overdue, reminders and the project. |
| `ekomplet_find_overdue_invoices` | Booked sales invoices that are due and not paid in full, per customer, largest amount first, with days overdue and the latest reminder: for "who owes us money?". |
| `ekomplet_get_invoice` | One sales invoice by id, optionally with its lines. |
| `ekomplet_list_invoice_lines` | Sales invoice lines: of some invoices, in a period, or one line by id. |
| `ekomplet_list_offers` | Offers (tilbud), one page at a time, optionally with E-Komplet's totals. |
| `ekomplet_find_offers_to_follow_up` | Open offers (not won, still active) whose follow-up date has come, or that run out within some days, earliest first: for "which offers should I call about this week?". |
| `ekomplet_get_offer` | One offer by id, optionally with its lines and texts. |
| `ekomplet_get_offer_pdf` | The offer as the PDF E-Komplet makes of it (base64). |
| `ekomplet_list_offer_lines` | Offer lines: of one offer, in a period, filtered on one field, or one line by id. |
| `ekomplet_list_offer_states` | The status history of offers (sent, accepted, rejected and the like): of one offer, in a period, or filtered on one field. |
| `ekomplet_list_offer_texts` | The title, description and note of offers: of one offer, in a period, or filtered on one field. |
| `ekomplet_list_purchase_invoices` | Purchase invoices (købsfakturaer from wholesalers and subcontractors), one page at a time; or one by id. The supplier's bank details are left out. |
| `ekomplet_list_purchase_invoice_lines` | Purchase invoice lines (the items bought, with prices and projects), one page at a time, filtered on one field. |
| `ekomplet_list_accounts` | The chart of accounts (finanskonti) with balances on a date, optionally with sub-accounts; one account by its number (kontonummer) on a date; or one account by id (its current balance). |
| `ekomplet_list_ledger_entries` | Ledger entries (finansposteringer) in a period, one page at a time. |
| `ekomplet_list_budgets` | The financial budgets (per account and period, with department, carrier and purpose), one page at a time; or one by id. The period filters on the start date only. |
| `ekomplet_list_subscriptions` | Subscriptions (abonnementer: service agreements invoiced on a schedule), optionally for one customer; or one by id. |
| `ekomplet_list_catalogs` | The wholesalers' item catalogs on the site. |
| `ekomplet_find_items` | Find catalog items by exact EAN numbers and/or item numbers, with catalog and price. |
| `ekomplet_list_standard_lines` | The standard lines (standardvarer) of the site, or those of one project group. |
| `ekomplet_list_project_quality_forms` | A project's quality forms (KS-skemaer) with their answers, by project id or project number; or only their metadata, one page at a time (by id or number). |
| `ekomplet_get_quality_form` | One quality form (KS-skema) with its answers, by its record id. |
| `ekomplet_get_quality_report_pdf` | Quality reports as PDF (base64): one form by record id, or every form of a project by project number, for the handover. |
| `ekomplet_create_project` *(write)* | Create a project (sag): customer, type, name, description, dates, group, manager, address, contact, and optionally its first worksheets. |
| `ekomplet_update_project` *(write)* | Change fields on a project; only the fields given change. |
| `ekomplet_update_project_description` *(write)* | Replace a project's description. |
| `ekomplet_add_project_items` *(write)* | Add item lines (materials) to a project, by project id or number, optionally tied to a purchase invoice. |
| `ekomplet_upload_project_document` *(write)* | Attach a file to a project's documentation, by project id or number, as base64, at most 10 MB: photos, PDFs, office documents, text files and drawings (dwg, dxf). The file name has no folder, and the MIME type must fit its extension. |
| `ekomplet_add_project_budget` *(write)* | Add budget to a project: cost (materials and two of hour rate, total hours and piece work; E-Komplet works out the third), sales (materials, salary, miscellaneous), and miscellaneous or supplier budget lines. |
| `ekomplet_update_project_budget` *(write)* | Change a project's budget totals. |
| `ekomplet_create_worksheets` *(write, batch)* | Create up to 100 worksheets (jobs) on projects, by project id or number, optionally each with a calendar event. |
| `ekomplet_update_worksheets` *(write, batch)* | Change up to 100 worksheets: employee, date, status (not started, in progress, partially completed), description, address, contact or cost code. Each is read just before; its start date and status are sent as they are unless new ones are given, and a completed, closed or exported worksheet is not changed. |
| `ekomplet_set_worksheet_statuses` *(write, batch)* | Set secondary statuses (yes/no marks) on worksheets. |
| `ekomplet_register_hours` *(write, batch)* | Register up to 200 hour registrations for employees on projects, by project id or number, for example a week of hours. |
| `ekomplet_update_hours` *(write, batch)* | Correct up to 200 existing hour registrations by id. |
| `ekomplet_register_my_hours` *(write, batch)* | Register the person's own hours on projects (up to 50 rows), by project id or number, as their own employee in E-Komplet, found by their email. |
| `ekomplet_update_my_hours` *(write, batch)* | Correct the person's own hour registrations (up to 50) by id, from ekomplet_list_my_hours: hours, day, project, note or cost code. |
| `ekomplet_create_employee` *(write)* | Create an employee (montør or other) with number, name, start date and contact details. |
| `ekomplet_update_employee` *(write)* | Change an employee's number, name, dates, contact details, position or planning marks; only the fields given change. |
| `ekomplet_create_customer` *(write)* | Create a customer (debitor) with name, CVR, EAN, contact details, payment terms and address. |
| `ekomplet_create_supplier` *(write)* | Create a supplier (kreditor): name, CVR, contact details, payment terms, address, and whether it is a subcontractor. |
| `ekomplet_save_contact` *(write)* | Create a contact person on a customer or a supplier, or change one by id; a change keeps the name, phone and email it does not give. |
| `ekomplet_create_project_invoice` *(write)* | Create a draft sales invoice (fakturagrundlag) for a project by its project number, from what is ready to invoice. When E-Komplet reports an error, the project's draft invoices are given, because the invoice may exist. |
| `ekomplet_update_invoice_texts` *(write)* | Change the texts on a draft sales invoice (fakturagrundlag): work description, project description, billing note and work notes. |
| `ekomplet_set_invoice_requisition_number` *(write)* | Set or clear the requisition number (rekvisitionsnummer) on a draft invoice; E-Komplet changes it only on a draft. |
| `ekomplet_add_invoice_lines` *(write, batch)* | Add up to 200 lines to draft invoices (fakturagrundlag). |
| `ekomplet_update_invoice_lines` *(write, batch)* | Change up to 200 lines of draft invoices (fakturagrundlag). The fields E-Komplet gives for a line, its item state and dimensions included, are sent back as they are; VAT type, EAN, ordering and catalog are not in E-Komplet's answer and must be given again when the line has them. |
| `ekomplet_delete_invoice_lines` *(write, batch)* | Delete up to 100 lines of draft invoices. |
| `ekomplet_delete_draft_invoices` *(write, batch)* | Delete up to 50 draft invoices (fakturagrundlag). |
| `ekomplet_create_offer` *(write)* | Create an offer (tilbud) for a customer or a quick customer, as the offer editor does: the number comes from the site's series unless given, and price group, profit group and payment terms follow the customer. |
| `ekomplet_update_offer` *(write)* | Change an offer that is still open; only the fields given change, and an empty text clears it. |
| `ekomplet_update_offer_texts` *(write, batch)* | Set the title, description and note on up to 100 offers; an empty text clears it. |
| `ekomplet_add_offer_lines` *(write, batch)* | Add up to 200 lines to offers: work, items, standard items, subcontracts, free text, headers, blank lines and subtotals. |
| `ekomplet_update_offer_lines` *(write, batch)* | Change up to 200 offer lines by id. |
| `ekomplet_save_budget` *(write)* | Create a financial budget for an account and a period, or change one by id: amount, account, department, carrier and purpose. A change reads the budget first and changes only the fields given. |
| `ekomplet_save_dimension` *(write)* | Create a department, carrier (bærer) or purpose (formål), or change or deactivate one by id. |
| `ekomplet_create_cost_codes` *(write)* | Create cost codes (arter), sum cost codes (sumarter) or a cost code template. |
| `ekomplet_create_units` *(write)* | Create units the site measures in (stk., meter, timer); all or none. |
| `ekomplet_change_user_roles` *(write)* | Give a user roles in E-Komplet, or take roles away. |

### Guard rails

- **Drafts only.** A sales invoice or an invoice line is deleted or changed only while the invoice is a draft (fakturagrundlag): the server reads the invoice just before and sends nothing for one that is booked or sent.
- **No bank details.** `create_supplier` has no bank fields (IBAN, account, payment type): who receives money is never chosen through this server. No tool moves money. Bank details are also left out of what the tools read (`get_site_info`, `list_purchase_invoices`, `find_suppliers`).
- **A change keeps what it does not name.** An hour registration, an invoice line, an offer line, a project budget, a worksheet, an employee, a contact and a financial budget are read just before a change, and only the fields given change. An hour registration is found by id in every year, so one from last year can be corrected in January.
- **Projects by number.** A project number must match exactly one project; none or several, and nothing is sent.
- **The person's own hours.** `register_my_hours` takes no hour rate, and `update_my_hours` changes only the person's own registrations that are not approved yet.
- **Salary stays as it is.** `update_employee` reads the employee first and keeps salary, user and planning fields; it cannot change them.
- **Errors in a 200 answer.** E-Komplet often answers HTTP 200 with an error in the body, and some endpoints (customers, offers, purchase invoices) answer in PascalCase (`HasErrors`, `Data`); every answer is read in camelCase, and every list in an answer the tools pass on is too. A read with `hasErrors`, a non-empty `errors` or `validationErrors`, also inside the hour container, is always an error, so no overview is built on a failed answer. A change is:
  - **refused** (nothing done) when only validation errors came back, when `data` is `false`, or on an endpoint that is all or nothing (offers, offer lines, offer texts);
  - of **unknown** outcome when the record is in `errorObjects` (a worksheet there was created and must not be sent again; for suppliers E-Komplet itself calls the outcome unknown, also when `hasErrors` is false) or when only error messages came back;
  - passed on **with a warning** when part was done.
  E-Komplet's validation messages are passed on as its data: marked, at most 10 and each cut to 300 characters. Its other error texts (`errorMessage`, `errorMessages`) are never passed on.
- **The outcome as a field.** A change that ends in an error carries `outcome` on the gateway result, and each batch row that was not carried out carries `outcome` too: `not_sent` (nothing was sent), `refused` (E-Komplet did nothing) or `unknown` (it may have been carried out; check before repeating). The texts say the same in words and are unchanged.
- **The rate limit.** E-Komplet counts requests per key and minute and answers 429 with an empty body. A 429 without a Retry-After goes back at once (no quick retries that only use up the quota), and its text says to wait until the next minute; in a batch, the rows after it are not sent.

## What is deliberately not exposed

- The bulk imports (customers, employees, employee categories, calculation templates, labour components, multi-level titles, associations): they replace data in bulk and are a one-time setup task done in E-Komplet.
- The site logo and the company's bank details in `get_site_info`, and the supplier's bank details on purchase invoices.
- Bank fields on suppliers (see above).

## What the API cannot do

- Delete anything but draft invoices and their lines; projects, worksheets, hours, offers and customers cannot be deleted through the API.
- Change a customer or a supplier after it is created, other than through the bulk import.
- Give an overview of what is ready to invoice: each worksheet has `readyToBill` (`list_worksheets`), and `create_project_invoice` makes the draft from what E-Komplet holds ready.

## Quick start

Requires Node.js 22 or later, an E-Komplet API key and the name of your site. The package is not published on npm; build it from source (or use the container image below):

```bash
git clone https://github.com/borgels/mcp-server-e-komplet.git
cd mcp-server-e-komplet
npm ci
npm run build
```

Claude Code (from the cloned folder):

```bash
claude mcp add ekomplet \
  --env EKOMPLET_API_KEY=<key> --env EKOMPLET_SITE_NAME=<site> \
  -- node /path/to/mcp-server-e-komplet/dist/transports/stdio.js
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "ekomplet": {
      "command": "node",
      "args": ["/path/to/mcp-server-e-komplet/dist/transports/stdio.js"],
      "env": {
        "EKOMPLET_API_KEY": "<key>",
        "EKOMPLET_SITE_NAME": "<site>"
      }
    }
  }
}
```

### Docker and HTTP

Images are published to `ghcr.io/borgels/mcp-server-e-komplet`: `latest` and the commit SHA from `main`, and `vX.Y.Z` for release tags. The container serves streamable HTTP at `/mcp` on port 3000, plus an unauthenticated `GET /healthz`.

```bash
TOKEN=$(openssl rand -hex 32); echo "$TOKEN"
docker run -d --name ekomplet-mcp -p 127.0.0.1:3000:3000 \
  -e EKOMPLET_API_KEY=<key> \
  -e EKOMPLET_SITE_NAME=<site> \
  -e MCP_HTTP_TOKEN="$TOKEN" \
  ghcr.io/borgels/mcp-server-e-komplet:latest

claude mcp add --transport http ekomplet http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer $TOKEN"
```

To keep an audit log in the container, mount a writable directory and point `EKOMPLET_AUDIT_LOG` into it (e.g. `-v ekomplet-audit:/audit -e EKOMPLET_AUDIT_LOG=/audit/audit.jsonl`); the image runs as the `node` user and `/app` is not writable.

Clients send `Authorization: Bearer <MCP_HTTP_TOKEN>`. The server will not start on a non-loopback address without a token of at least 32 characters. It does not terminate TLS; run it behind a reverse proxy or gateway that does.

## Configuration

Configuration is read from the environment (see `.env.example`). Invalid numbers, booleans, URLs and unknown tool names stop the server at startup. Booleans accept `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off`.

### Upstream API

| Variable | Default | Description |
|---|---|---|
| `EKOMPLET_API_KEY` | – | **Required.** The API key from E-Komplet. |
| `EKOMPLET_SITE_NAME` | – | **Required.** The name of your E-Komplet site, sent as `sitename`. |
| `EKOMPLET_BASE_URL` | `https://externalaccessapi.e-komplet.dk` | Base URL of the API. Must be `https` (loopback `http` is allowed for local mocks). |
| `EKOMPLET_ALLOW_CUSTOM_BASE_URL` | `false` | Allow a base URL outside `e-komplet.dk`. |
| `EKOMPLET_TIMEOUT_MS` | `30000` | Timeout per request attempt. |
| `EKOMPLET_MAX_CONCURRENCY` | `4` | Maximum concurrent upstream requests. |
| `EKOMPLET_MAX_RESPONSE_BYTES` | `10485760` | Largest response body read (at most 100 MB). |

### Access control

| Variable | Default | Description |
|---|---|---|
| `EKOMPLET_ENABLE_WRITES` | `false` | Enable the write tools. |
| `EKOMPLET_DISABLED_TOOLS` | – | Comma-separated tool names to disable, with or without the `ekomplet_` prefix. |
| `EKOMPLET_AUDIT_LOG` | – | Path of a JSONL audit log: one record per tool call start, finish and error, with ids in clear text, free text hashed, duration, status and the caller passed by an embedding host. Write tools refuse to run if the log cannot be written. |

### HTTP transport

| Variable | Default | Description |
|---|---|---|
| `MCP_HTTP_TOKEN` | – | Bearer token, at least 32 printable ASCII characters (also on loopback). Required unless bound to loopback. |
| `MCP_HTTP_HOST` or `HOST` | `127.0.0.1` (`0.0.0.0` in the image) | Bind address; `MCP_HTTP_HOST` takes precedence. |
| `PORT` | `3000` | Listen port. |
| `MCP_ALLOWED_ORIGINS` | localhost origins | Comma-separated browser origins allowed to call the server. |
| `MCP_ALLOW_ANY_ORIGIN` | `false` | Allow any origin; requires a token. |
| `MCP_ALLOWED_HOSTS` | loopback names on a loopback bind | Comma-separated accepted `Host` header names. |
| `MCP_MAX_BODY_BYTES` | `10485760` | Maximum request body. |
| `MCP_AUTH_FAILURE_LIMIT`, `MCP_AUTH_FAILURE_WINDOW_MS` | `20`, `60000` | Failed-authentication limit per client address; `0` disables it. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `false` | Permit a non-loopback bind without a token. Only for isolated networks. |

## Embedding (`./gateway`)

A host application can run the tools in-process instead of over MCP:

```ts
import { createEkompletGateway, ekompletToolCatalog } from 'mcp-server-e-komplet/gateway';

const gateway = createEkompletGateway({ apiKey: tenant.apiKey, siteName: tenant.siteName });
const result = await gateway.callTool('get_project', { projectId: 2314 }, { caller: 'user@example.test' });
```

- **Explicit credentials.** `apiKey` and `siteName` are required (`baseUrl` defaults to E-Komplet's address); a missing value throws when the gateway is created. A gateway never reads `EKOMPLET_API_KEY`, `EKOMPLET_SITE_NAME` or `EKOMPLET_BASE_URL` from the environment, so one tenant cannot silently fall back to the process's credentials. The stdio and HTTP transports still read them from the environment.
- **Several tenants in one process.** Create one gateway per set of credentials. Each instance redacts error text, tool results and audit records with its own key only; no secret is kept in a process-wide registry, and a dropped instance releases its key.
- **Instance policy from the host.** Pass `policy` to `createEkompletGateway`: `enableWrites` (default false), `disabledTools` (must name known tools) and `audit`, a function that receives each audit record instead of `EKOMPLET_AUDIT_LOG` (without it the instance writes no audit; a write tool does not run if the sink throws on its start record). An instance with `policy` reads none of `EKOMPLET_ENABLE_WRITES`, `EKOMPLET_DISABLED_TOOLS`, `EKOMPLET_AUDIT_LOG` or `EKOMPLET_ALLOW_CUSTOM_BASE_URL`, so tenants in one process can have different settings. Without `policy` the instance uses the environment, like the MCP server. Each call runs in a scope of its own, so a call made from inside another instance's call never inherits its policy, sink or redactor, and every audit record is redacted as a whole with the instance's own key before the sink sees it. The limits (`EKOMPLET_TIMEOUT_MS`, ...) are still read from the environment and apply to every gateway in the process. Per-user and per-tenant authorization is the host's job.
- **Result format.** A successful `callTool` result has `structuredContent` and one text block: a short summary, a blank line, and the same data as compact JSON, as the MCP specification recommends (many clients read only the text). The JSON is built from the redacted result, so it holds exactly `structuredContent`. An error result has only its text (a batch in which every row failed also keeps its outcome per row in `structuredContent`), and, when the upstream API answered with an HTTP error, `failure: { httpStatus, requestId? }`: the status, and the vendor's request id from a response header (`REQUEST_ID_HEADERS` in `src/errors.ts`) only when it is a hex id of 8 to 64 characters (one run of hex digits, or groups of four or more joined by single hyphens, as in a UUID) and does not hold the shape of a personal number. A host can count failures from it without reading their text. Never the response body, the vendor's error code or message. An error result of a change tool also has `outcome`: `not_sent` (no write request was made), `refused` (E-Komplet answered its one write and did nothing) or `unknown` (the change may have been carried out); a batch row that was not carried out has the same field (`GatewayChangeOutcome`, `GATEWAY_CHANGE_OUTCOMES`).
- **Answers in a fixed form.** A tool that declares an output form (`outputSchema` in the catalog and on `gateway.tools`, JSON Schema with an object root) returns its data as `structuredContent` in exactly that form: amounts as decimal strings with exactly two decimals and an ISO 4217 currency code (or integers in minor units, named so, also for a currency with 0 or 3 decimals), dates as ISO 8601, a value the vendor did not give as `null`. A host can list the form to its clients and check each answer against it. Over MCP the server checks the answer itself before it sends `structuredContent`; one that does not fit is never refused, it goes on as text only behind a note that the call succeeded, marked as an error for the protocol only (a client with the form refuses a successful answer without `structuredContent`). A tool without a form passes the vendor's data on as before.
- **Act as a person.** A host that has verified the person a call is made for passes `actAs: { email, name? }` in the call context (`src/act-as.ts`). A handler reads it with `currentActAs()` and makes the call's changes as the person's own user in the system, found by that email (a header or a user field, as the vendor documents it). When the person has no single active user there, or the key may not act for others, the handler throws `ActAsRefusedError` and the result is an error with `actAsRefused` (`no_user`, `not_permitted`) and a fixed text: a change is never made as the key's own user instead. A malformed `actAs` refuses the call (`invalid`) before anything is sent. Whether a read also goes as the person is decided per server and written in its README. The server adds the email to no audit record, text or field of its own; data the system returns is passed on as it is. Only an absent `actAs` means no person (`null` is refused). Without `actAs` every call runs as the key's own user. E-Komplet's API has no users: the "my" tools find the person's own employee (montør) by the email and work on that employee's worksheets and hours; every other tool goes as the key.
- **Changes in batch.** A batch tool changes many independent rows in one call (`src/batch.ts`): its input is `items`, 1 to 200 rows (`MAX_BATCH_ITEMS`; a tool may set a lower limit for its API, never a higher one). Every row is checked before anything is sent (its schema, then the tool's own check, such as two rows for the same record); one bad row and nothing is sent, and the error names the row (`items[3].price`). Where the API has a batch endpoint the rows go through it, split into the vendor's own chunk size; otherwise each row is its own request, at most 4 at a time (`BATCH_CONCURRENCY`). After a 401, 403 or 429 the rows not yet sent are not sent. The answer's `structuredContent` has `total`, `ok`, `failed`, `unknown` and `items`, one outcome per row by its `index`: `ok`, `failed` (certainly not carried out, with the reason: never sent, or its write request itself was refused with a 4xx other than 408) or `unknown` (a timeout, a 3xx, a 408 or a 5xx on the write, or any error from a request after the write: it may have been carried out, so check it before repeating it). A server marks the one request that writes a row with `rowWrite`; an error from any other request leaves the row `unknown`. The person to act as is resolved once, before the rows are sent. A result withheld by the key check says that the rows may have been carried out. The text says first what happened to the rows; it says that the call changed nothing only when every row failed, and only then is the result an error. The catalog marks a batch tool with `batch: { itemsField: 'items', maxItems, itemLogFields }`: `itemLogFields` names the fields of a row a host may log (ids, numbers, amounts; never free text), so a host can write one log line per row before it calls the tool and one outcome per row after it. For the host's permission check a batch is one call to one tool.
- **Tool catalog.** `ekompletToolCatalog` is a frozen list of every tool: `name` (without the `ekomplet_` prefix), `title`, `description`, `riskLevel` (`read`, `write` or `destructive`), `enabledByDefault`, `inputSchema` (JSON Schema), `outputSchema` (JSON Schema, only on a tool with a fixed answer form), `batch` (only on a batch tool, see above), `functions` (the business functions it carries out, see below), `broad` (true when a tool can read more than its name says, so a host gives it only to roles that may read everything) and `upstream`, the API requests the tool may make (`access`, `method` and path template). It is generated from the same tool table as the MCP server, so it cannot drift from the registered tools. `ekompletGatewayTools` holds the same definitions without `upstream` and `broad`; `gateway.tools` lists those enabled on the instance.
- **Business functions.** Every tool says which business functions it carries out against the vendor's API: `functions` on the tool definition, in the catalog and on `gateway.tools`, with ids from the shared, versioned list in `src/functions.ts` (`supplier.create`, `supplier.bank_details`, `payment.approve`, `payment.execute`, `payment.refund`, `payment.register`, `ledger.post`, `invoice.issue`, `credit_note.issue`, `payroll.change`, `user.create`, `user.assign_role`, `user.grant_admin`). A host uses them to warn about segregation of duties, for example that one person can both create a supplier and pay it. A read tool has `functions: []`. A write tool that carries out none of them also has `[]`, with a comment saying so. Here `create_supplier` has `supplier.create`, `create_project_invoice` has `invoice.issue`, and `change_user_roles` has `user.assign_role` and `user.grant_admin`. A tool that does two names both: one that creates a supplier together with its bank details has `['supplier.create', 'supplier.bank_details']`, and one that sends an invoice and posts it has `['invoice.issue', 'ledger.post']`. An id never changes meaning: a changed function gets a new id and the old one is marked `deprecated`; the list only grows, and each change raises `FUNCTIONS_VERSION`. `ekompletServerInfo` says which version of the list the tools are labelled against (`functionsVersion`) and, when it is known, the vendor's API version (`vendorApi`, `v4` here), so a host can see when either changes. The conformance test runs `functionLabelProblems` on the catalog: a tool without `functions`, an unknown or deprecated id, or a function on a read tool fails it.

## Threat model

What this server guarantees about the API key, and what it does not. It is
the yardstick for every change that touches errors, results or audit.

**Scope.** Guarantees (a), (b) and (c) apply to the embeddable gateway
(`./gateway`), the surface a multi-tenant host uses. The standalone MCP
server, configured from the environment for one key, keeps best-effort
redaction: its errors and audit records are redacted with its key, but it is
not held to these guarantees.

**Guaranteed:**

- **(a) The key never reaches anything persisted or shared:** audit sinks and
  the audit log file, logs, error texts, export hooks or files. Errors are
  our own texts; audit records and everything a gateway instance returns are
  redacted with the instance's own key before they leave it.
- **(b) No vendor-controlled free text in errors.** An error carries our own
  fixed text, the HTTP status, numbers we parse (Retry-After), and codes from
  a fixed list we wrote down; never a response body, a vendor message or
  code, a redirect's `Location`, a type or field name from the vendor, or
  the message of an error thrown while reading a response. A failure kept
  inside an otherwise returned result is the status or a fixed text as well.
  Errors never quote the key, the configured address or a refused configuration value (a timeout names its limit in milliseconds).
- **(c) Results go only to the tenant whose key it is.** One gateway
  instance per tenant; every call runs in a scope of its own; nothing about a
  tenant is kept in process-wide state. The MCP server serves one key.

**Not guaranteed (residual risk):** a vendor that deliberately echoes the
customer's own key back in data. Results are redacted on a best-effort
basis: the exact key and its URL- and JSON-encoded forms, in strings, object
keys and the string form of numbers and booleans, are replaced by
`"‹redacted›"` before anything is serialised. Only the whole key is matched
in a result or an error text: the system's data is passed on as it came, and
a text that only shares some characters with the key is ordinary data. A key
that comes back otherwise transformed (cut short, split into pieces,
reversed, re-encoded, hashed) is not recognised. Such data reaches only the
tenant whose key it is, which already holds the key. **What leaves a gateway does not hold the key.** This is checked at
the sink, not inferred from our texts: every output is checked in its final
form, and one that fails the check is replaced by a fixed fallback. A tool
result as a whole (outer fields such as `isError` included) must not hold
the whole key in any of its forms; the tool list, audit records, stderr
lines and construction errors must not hold a piece of 6 characters of the
key (or of one of its encoded forms). Pieces are looked for only there,
never in what goes back to the caller (`SecretRedactor.forRecords`), and a
value derived from a secret and something public (base64 of `id:secret`,
say) is added with `addDerived`, so it is only ever matched whole. A result becomes a fixed
"withheld" error, an audit record or line becomes a fixed one, and a
construction error becomes the fixed refusal. Every error a gateway throws is a fresh error in final form: no `cause`, a `stack` of only `name: message` (no frames, paths or function names), and name, message and stack masked against the secret. The fallbacks are a small,
closed set (`src/fallbacks.ts`), and a key that shares a piece with any of
them, or with the tool list, is refused when the gateway is created.

**Key admission.** Every key is a secret the vendor issues. A gateway
accepts only printable ASCII (0x21-0x7E) of at least 16 characters, checked
before anything is built from the key. As a cheap first filter it also
refuses a key that shares a piece of 6 characters with a string literal in
`src/` (`src/fixed-corpus.generated.ts`, kept up to date by a test). The
refusal is a fixed text that never repeats the key. The standalone MCP server applies the same redaction to errors
and audit records on a best-effort basis; its successful results are passed
on as the API returned them.

## Security model

- **One shared identity.** Every caller acts with the rights of the configured API key. Give it the least rights that work and rotate it regularly.
- **Per-user authorization belongs in front of the server.** The server checks a single bearer token and does not know the end user. For multi-user use, run it behind an identity-aware gateway that decides which users may call which tools, holds the bearer token, and is the only network path to the server. Hosts can also embed the tools through the `./gateway` module export and pass the caller identity into the audit log.
- **Tool access is not data access.** A gateway controls who may call which tool; every permitted caller still sees everything the API key can see. To separate data, run several instances with different keys.
- **Writes are off by default.** Write tools are annotated as destructive so clients can ask for confirmation. Read-only tools get a client that refuses non-GET requests. When `EKOMPLET_AUDIT_LOG` is set, a write tool does not run unless its start record is written; without it there is no audit record.
- **No answers are kept.** What the API answers is passed on to the caller and never stored or cached, not even briefly in memory: every call asks the API again. Rate limits are handled by retrying within a budget, not by reusing an earlier answer. The conformance test (`test/conformance.test.ts`) flags a cache in `src/`.
- **Upstream content is untrusted input.** Data returned by the API may be written by anyone with access to it. Tool results label it as data; clients that combine this server with other tools should treat it accordingly.
- **The API key stays on the API origin.** Redirects are never followed, the base URL must use `https`, and error messages and audit records are redacted (by each instance, with that instance's key) and size-capped. See the threat model above for what is and is not guaranteed.
- **The HTTP transport fails closed.** It refuses to start on a non-loopback address or with any origin allowed unless a token is set, compares tokens in constant time, throttles failed authentication per client address, checks `Origin` and `Host` (DNS rebinding), and caps request bodies.

Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Development

```bash
npm run dev          # stdio transport
npm run dev:http     # HTTP transport on 127.0.0.1:3000
npm run typecheck
npm test
npm run build
```

`test/conformance.test.ts` checks the baseline shared by all servers built from this template: license, Node versions, strict type checking, CI steps and pinned actions, Dependabot, README sections, changelog, no answer cache, and a title, risk level and input schema for every tool in the catalog. It is the same file in every server; change it in the template, never in a server.

Project layout:

| Path | Contents |
|---|---|
| `src/tools/ekomplet.ts` | Shared tool table (MCP and gateway), policy and audit wrapper. |
| `src/ekomplet/` | Upstream client, API calls, policy, audit, tool annotations. |
| `src/transports/` | stdio and HTTP entry points; HTTP auth, origin and host checks. |
| `src/gateway.ts` | Embeddable entry point (`./gateway` export). |
| `src/config-env.ts` | Validated environment readers. |

## Releasing

Releases are GitHub releases with the npm tarball attached; npm and the MCP Registry are used only when the repository variable `NPM_PUBLISH` is `true`.

1. Bump the version in `package.json`, `server.json` (`version` and the npm package `version`) and `src/version.ts`; tests and CI check that they agree. Update `CHANGELOG.md`. Merge.
2. Tag the merged commit and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`. Every version gets its tag, also one that is only used embedded, so each published or vendored package can be traced to its commit.
3. `release.yml` tests, packs and publishes the tarball to npm through trusted publishing (no stored token; npm adds provenance when the repository is public), then publishes `server.json` to the MCP Registry. Versions already on npm or in the registry are skipped, so a failed run can be re-run. Pre-release tags (`vX.Y.Z-rc.1`) go to the npm dist-tag `next` and not to the registry. `publish.yml` pushes the `vX.Y.Z` image.

The first version of a new package is published by hand; see the header of `.github/workflows/release.yml` (and [docs/NEW-SERVER.md](docs/NEW-SERVER.md)).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them.
