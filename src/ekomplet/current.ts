import { z } from 'zod/v4';
import { BatchRowNotSentError } from '../batch.js';
import type { UpstreamClient } from './client.js';
import { asObject, compact, dateTime, idOf, listAll, num, P, readAnswer, round2, rowsOf, seg, text, type Row } from './api.js';

/**
 * Reading a record just before it is changed, so a change keeps what it does not name: E-Komplet writes an hour
 * registration, an invoice line, an offer line and a project budget as they are sent, and a field left out would be
 * cleared. Also the overviews that answer a question in one call (overdue invoices, offers to follow up, projects over
 * their budget hours). Everything is read again on every call; nothing is kept.
 */

/* ------------------------------------------------------------------ reading one record */

/**
 * The period sent with a lookup of hour registrations by id. Without dates E-Komplet searches only the current calendar
 * year (1 January to 31 December), so from 1 January a registration from December could not be found or corrected.
 */
export const HOUR_LOOKUP_WINDOW = { fromDate: '2000-01-01T00:00:00', toDate: '2099-12-31T23:59:59' } as const;

/** One hour registration as E-Komplet gives it now, or a row refused before anything is sent. */
export async function currentHour(client: UpstreamClient, hourId: number): Promise<Row> {
  const rows = rowsOf(
    readAnswer(await client.search(`${P}/fitterhours/query`, undefined, { id: String(hourId), page: 1, pageSize: 1, ...HOUR_LOOKUP_WINDOW })),
  );
  const row = rows.find(entry => num(entry.id) === hourId);
  if (!row) throw new BatchRowNotSentError('Not sent: E-Komplet has no hour registration with that id on this site.');
  return row;
}

/** The fields of an hour registration for a write: what E-Komplet has now, with the given fields on top. */
export function mergedHourBody(
  current: Row,
  change: { employeeId?: number; projectId?: number; date?: string; hours?: number; employeeCategoryId?: number; hourRate?: number; note?: string; projectCostCodeId?: number },
  hourId: number,
) {
  return compact({
    fitterHourID: hourId,
    date: change.date !== undefined ? dateTime(change.date) : text(current.date) ?? undefined,
    fitterID: change.employeeId ?? num(current.fitterID) ?? undefined,
    projectID: change.projectId ?? num(current.projectID) ?? undefined,
    fitterCategoryID: change.employeeCategoryId ?? num(current.categoryID) ?? undefined,
    count: change.hours ?? num(current.hours) ?? undefined,
    hourRate: change.hourRate ?? num(current.hourRate) ?? undefined,
    note: change.note ?? text(current.note) ?? undefined,
    projectCostCodeID: change.projectCostCodeId ?? num(current.projectCostCodeID) ?? undefined,
  });
}

/** One invoice line as E-Komplet gives it now. */
export async function currentInvoiceLine(client: UpstreamClient, lineId: number): Promise<Row> {
  const rows = rowsOf(readAnswer(await client.get(`${P}/invoicelines/${seg(lineId, 'lineId')}`)));
  const row = rows.find(entry => num(entry.id) === lineId);
  if (!row || num(row.invoiceID) === null) throw new BatchRowNotSentError('Not sent: E-Komplet has no invoice line with that id on this site.');
  return row;
}

/** One offer line as E-Komplet gives it now. */
export async function currentOfferLine(client: UpstreamClient, lineId: number): Promise<Row> {
  const rows = rowsOf(readAnswer(await client.get(`${P}/offers/lines/${seg(lineId, 'lineId')}`)));
  const row = rows.find(entry => num(entry.id) === lineId);
  if (!row) throw new BatchRowNotSentError('Not sent: E-Komplet has no offer line with that id on this site.');
  return row;
}

/** The fields of an offer line E-Komplet takes in an update, as it names them in its answer too. */
export const OFFER_LINE_FIELDS = [
  'offerID',
  'offerItemStateID',
  'itemCode',
  'description',
  'longText',
  'positionNumber',
  'unitCount',
  'unitID',
  'grossPrice',
  'purchaseDiscountPercent',
  'salesPrice',
  'saleDiscountPercent',
  'vatTypeID',
  'profit',
  'coverage',
  'ordering',
  'fitterRate',
  'socialFee',
  'ean',
  'catalogID',
  'catalogItemGroupID',
  'fitterCategoryID',
  'sumCostCodeID',
  'costCodeID',
  'parentID',
  'isFixedAmount',
] as const;

/** An offer line for a write: the line as E-Komplet has it now, with the given fields (already in its names) on top. */
export function mergedOfferLine(current: Row, change: Row, lineId: number): Row {
  const kept: Row = {};
  for (const field of OFFER_LINE_FIELDS) {
    const value = current[field];
    if (value !== undefined && value !== null) kept[field] = value;
  }
  return { ...kept, ...compact(change), id: lineId };
}

/** A project's current budget totals, as E-Komplet gives them, in the names its update takes. */
export async function currentProjectBudget(client: UpstreamClient, projectId: number): Promise<Row> {
  const answer = asObject(readAnswer(await client.get(`${P}/projects/budgets/${seg(projectId, 'projectId')}`)));
  const list = Array.isArray(answer.successObjects) ? answer.successObjects : Array.isArray(answer.data) ? answer.data : [answer.successObjects ?? answer.data];
  const first = asObject(list[0]);
  const budget = asObject(first.projectBudget);
  const cost = asObject(budget.projectBudgetCostResponseDTO);
  const sales = asObject(budget.projectBudgetSalesResponseDTO);
  const budgetId = num(budget.projectBudgetID);
  if (budgetId === null) throw new Error('E-Komplet gave no budget for that project. Add one first (ekomplet_add_project_budget).');
  return compact({
    id: budgetId,
    projectID: projectId,
    materialCosts: num(cost.materials) ?? undefined,
    hourlyRate: num(cost.hourlyRate) ?? undefined,
    totalFitterHours: num(cost.fitterHoursTotal) ?? undefined,
    pieceWork: num(cost.pieceWork) ?? undefined,
    totalAddZones: num(cost.additionalZones) ?? undefined,
    socialFeesPercent: num(cost.socialFeesPercent) ?? undefined,
    projectPosts: num(cost.projectPosts) ?? undefined,
    salesMaterials: num(sales.materials) ?? undefined,
    salesSalaryTotal: num(sales.salaryTotal) ?? undefined,
    salesMiscellaneous: num(sales.miscellaneous) ?? undefined,
  });
}

/* ------------------------------------------------------------------ the person's own hours */

export const myHoursShape = {
  fromDate: z.string(),
  toDate: z.string(),
  totalHours: z.number(),
  perProject: z
    .array(z.strictObject({ projectId: z.string().nullable(), project: z.string().nullable(), hours: z.number() }))
    .describe('Largest first.'),
  entries: z
    .array(
      z.strictObject({
        hourId: z.string().nullable().describe('Use it with ekomplet_update_my_hours.'),
        date: z.string().nullable(),
        projectId: z.string().nullable(),
        project: z.string().nullable(),
        hours: z.number(),
        note: z.string().nullable(),
        approved: z.boolean().describe('An approved registration is changed only by the office.'),
      }),
    )
    .describe('Each registration, oldest first.'),
  truncated: z.boolean(),
};

/** The person's own registrations in a period: each one, and the sum per project. */
export async function myHours(client: UpstreamClient, employeeId: number, input: { fromDate: string; toDate: string }) {
  const { rows, truncated } = await listAll(client, `${P}/paginatedfitterhours`, { fromDate: input.fromDate, toDate: input.toDate }, 'pageSize');
  const mine = rows.filter(row => num(row.fitterID) === employeeId);
  const perProject = new Map<string, { projectId: string | null; project: string | null; hours: number }>();
  let total = 0;
  const entries = mine
    .map(row => {
      const hours = num(row.hours) ?? 0;
      const projectId = idOf(row.projectID);
      const project = [text(row.projectReference), text(row.projectName)].filter(Boolean).join(' ') || null;
      const key = projectId ?? '';
      const sum = perProject.get(key) ?? { projectId, project, hours: 0 };
      sum.hours += hours;
      perProject.set(key, sum);
      total += hours;
      return {
        hourId: idOf(row.id),
        date: text(row.date)?.slice(0, 10) ?? null,
        projectId,
        project,
        hours: round2(hours),
        note: text(row.note),
        approved: text(row.approvedDate) !== null,
      };
    })
    .sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''));
  return {
    fromDate: input.fromDate,
    toDate: input.toDate,
    totalHours: round2(total),
    perProject: [...perProject.values()].map(entry => ({ ...entry, hours: round2(entry.hours) })).sort((a, b) => b.hours - a.hours),
    entries,
    truncated,
  };
}

/* ------------------------------------------------------------------ overviews */

const today = (now: Date) => now.toISOString().slice(0, 10);

export const overdueInvoicesShape = {
  asOf: z.string().describe('The day the invoices were due before.'),
  totalRemaining: z.number().describe('Remaining amount on all overdue invoices, in the currency E-Komplet gives (usually DKK).'),
  invoiceCount: z.number().int(),
  customers: z
    .array(
      z.strictObject({
        customerId: z.string().nullable(),
        name: z.string().nullable(),
        remaining: z.number(),
        oldestDueDate: z.string().nullable(),
        invoices: z.array(
          z.strictObject({
            invoiceId: z.string().nullable(),
            number: z.string().nullable().describe('The invoice number (bilagsnummer).'),
            dueDate: z.string().nullable(),
            daysOverdue: z.number().int().nullable(),
            remaining: z.number(),
            total: z.number().nullable(),
            projectId: z.string().nullable(),
            reminders: z.string().nullable().describe('The latest reminder number, if any.'),
          }),
        ),
      }),
    )
    .describe('Largest remaining amount first.'),
  truncated: z.boolean().describe('True when there were more invoices than could be read; then the list may miss some.'),
};

/**
 * Sales invoices that are due and not paid in full: booked (not drafts), with an amount remaining and a due date before
 * the day, per customer. Credit notes (a negative remaining amount) are left out.
 */
export async function overdueInvoices(client: UpstreamClient, input: { fromDate: string; toDate?: string }, now: Date = new Date()) {
  const asOf = today(now);
  const { rows, truncated } = await listAll(client, `${P}/invoices`, { fromDate: input.fromDate, toDate: input.toDate ?? asOf });
  const customers = new Map<string, { customerId: string | null; name: string | null; remaining: number; oldestDueDate: string | null; invoices: Array<Record<string, unknown>> }>();
  let total = 0;
  let count = 0;
  for (const row of rows) {
    if (row.isDraft === true) continue;
    const remaining = num(row.remainingAmount) ?? 0;
    if (remaining <= 0) continue;
    const due = text(row.dueDate)?.slice(0, 10) ?? null;
    if (!(row.isOverdue === true || (due !== null && due < asOf))) continue;
    const days = due === null ? null : Math.round((Date.parse(asOf) - Date.parse(due)) / 86_400_000);
    const customerId = idOf(row.customerID);
    const key = customerId ?? text(row.customerName) ?? '';
    const entry = customers.get(key) ?? { customerId, name: text(row.customerName), remaining: 0, oldestDueDate: null, invoices: [] };
    entry.remaining += remaining;
    if (due !== null && (entry.oldestDueDate === null || due < entry.oldestDueDate)) entry.oldestDueDate = due;
    entry.invoices.push({
      invoiceId: idOf(row.id),
      number: text(row.appendixNumber) ?? (num(row.appendixNumber) !== null ? String(row.appendixNumber) : null),
      dueDate: due,
      daysOverdue: days,
      remaining: round2(remaining),
      total: num(row.price),
      projectId: idOf(row.projectID),
      reminders: text(row.latestReminderNumber) ?? (num(row.latestReminderNumber) !== null ? String(row.latestReminderNumber) : null),
    });
    customers.set(key, entry);
    total += remaining;
    count += 1;
  }
  return {
    asOf,
    totalRemaining: round2(total),
    invoiceCount: count,
    customers: [...customers.values()]
      .map(entry => ({
        ...entry,
        remaining: round2(entry.remaining),
        invoices: entry.invoices.sort((a, b) => String(a.dueDate ?? '').localeCompare(String(b.dueDate ?? ''))),
      }))
      .sort((a, b) => b.remaining - a.remaining),
    truncated,
  };
}

export const offersToFollowUpShape = {
  asOf: z.string(),
  offers: z
    .array(
      z.strictObject({
        offerId: z.string().nullable(),
        number: z.string().nullable(),
        title: z.string().nullable(),
        customer: z.string().nullable(),
        status: z.string().nullable(),
        followUpDate: z.string().nullable(),
        validUntilDate: z.string().nullable(),
        salesPrice: z.number().nullable(),
        responsible: z.string().nullable(),
        reason: z.enum(['follow_up', 'expires']).describe('follow_up: its follow-up date has come; expires: it runs out within the days given.'),
      }),
    )
    .describe('Earliest date first.'),
  truncated: z.boolean(),
};

/**
 * Open offers that need a call: not won and still active, whose follow-up date has come (on or before the day), or
 * that run out within `expiresWithinDays`.
 */
export async function offersToFollowUp(
  client: UpstreamClient,
  input: { fromDate: string; expiresWithinDays?: number; responsible?: string },
  now: Date = new Date(),
) {
  const asOf = today(now);
  const horizon = new Date(Date.parse(asOf) + (input.expiresWithinDays ?? 7) * 86_400_000).toISOString().slice(0, 10);
  const { rows, truncated } = await listAll(client, `${P}/offers`, { fromDate: input.fromDate, toDate: asOf });
  const wanted = input.responsible?.trim().toLowerCase();
  const offers = rows
    .filter(row => row.isWon !== true && row.active !== false && text(row.wonDate) === null)
    .filter(row => !wanted || (text(row.responsible) ?? '').toLowerCase().includes(wanted))
    .flatMap(row => {
      const followUp = text(row.followUpDate)?.slice(0, 10) ?? null;
      const validUntil = text(row.validUntilDate)?.slice(0, 10) ?? null;
      const reason = followUp !== null && followUp <= asOf ? 'follow_up' : validUntil !== null && validUntil >= asOf && validUntil <= horizon ? 'expires' : null;
      if (reason === null) return [];
      return [
        {
          offerId: idOf(row.id),
          number: text(row.offerNumber) ?? (num(row.offerNumber) !== null ? String(row.offerNumber) : null),
          title: text(row.title),
          customer: text(row.customerName) ?? text(row.quickCustomerName),
          status: text(row.status),
          followUpDate: followUp,
          validUntilDate: validUntil,
          salesPrice: num(row.salesPrice),
          responsible: text(row.responsible),
          reason: reason as 'follow_up' | 'expires',
        },
      ];
    })
    .sort((a, b) => (a.followUpDate ?? a.validUntilDate ?? '').localeCompare(b.followUpDate ?? b.validUntilDate ?? ''));
  return { asOf, offers, truncated };
}

export const projectsOverBudgetShape = {
  projects: z
    .array(
      z.strictObject({
        projectId: z.string().nullable(),
        reference: z.string().nullable(),
        name: z.string().nullable(),
        responsible: z.string().nullable(),
        budgetHours: z.number(),
        registeredHours: z.number(),
        overBudget: z.number().describe('Registered minus budget hours.'),
        percentUsed: z.number().describe('Registered hours as a percentage of the budget hours.'),
        coveragePercent: z.number().nullable(),
      }),
    )
    .describe('Most over budget first.'),
  projectsRead: z.number().int(),
  withoutBudget: z.number().int().describe('Open projects without budget hours, which cannot be compared.'),
  truncated: z.boolean(),
};

/**
 * Open projects whose registered hours have reached a share of their budget hours (`thresholdPercent`, default 100):
 * the hours registered on each project against the hours in its budget.
 */
export async function projectsOverBudget(client: UpstreamClient, input: { thresholdPercent?: number; responsible?: string }) {
  const threshold = input.thresholdPercent ?? 100;
  const { rows, truncated } = await listAll(client, `${P}/projects`, {
    searchAttribute: 'IsClosed',
    searchOperator: 'Equals',
    search: 'false',
    includeFitterHours: 'true',
  });
  const wanted = input.responsible?.trim().toLowerCase();
  let withoutBudget = 0;
  const projects = rows
    .filter(row => row.isClosed !== true)
    .filter(row => !wanted || (text(row.responsibleName) ?? text(row.responsible) ?? '').toLowerCase().includes(wanted))
    .flatMap(row => {
      const cost = asObject(asObject(row.projectBudget).projectBudgetCostResponseDTO);
      const budget = num(cost.fitterHoursTotal);
      if (budget === null || budget <= 0) {
        withoutBudget += 1;
        return [];
      }
      const hours = Array.isArray(row.fitterHours) ? row.fitterHours.map(asObject) : [];
      const registered = round2(hours.reduce((sum, hour) => sum + (num(hour.hourSpent) ?? 0), 0));
      const percent = round2((registered / budget) * 100);
      if (percent < threshold) return [];
      return [
        {
          projectId: idOf(row.projectID),
          reference: text(row.reference),
          name: text(row.projectName),
          responsible: text(row.responsibleName) ?? text(row.responsible),
          budgetHours: budget,
          registeredHours: registered,
          overBudget: round2(registered - budget),
          percentUsed: percent,
          coveragePercent: num(row.coverageInPercent),
        },
      ];
    })
    .sort((a, b) => b.overBudget - a.overBudget);
  return { projects, projectsRead: rows.length, withoutBudget, truncated };
}
