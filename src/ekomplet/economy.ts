import { z } from 'zod/v4';
import { BatchRowNotSentError, rowWrite, runBatch, type BatchOutcome } from '../batch.js';
import type { UpstreamClient } from './client.js';
import {
  asObject,
  describeError,
  EkompletRefusedError,
  idOf,
  listAll,
  num,
  P,
  readAnswer,
  round2,
  rowsOf,
  seg,
  text,
  uniqueBy,
  withChangeOutcomes,
  writeAnswer,
  type Row,
} from './api.js';

/**
 * The summarising tools: a project's economy in one answer, hours added up per employee or project, and who has
 * registered too few hours in a period. They read the API again on every call and keep nothing.
 */

const nullableNumber = z.number().nullable();

export const projectEconomyShape = {
  projectId: z.string().describe("The project's id."),
  reference: z.string().nullable().describe('The project number.'),
  name: z.string().nullable(),
  customerId: z.string().nullable(),
  isClosed: z.boolean().nullable(),
  isWorkInProgress: z.boolean().nullable().describe('Igangværende arbejde (work in progress).'),
  coveragePercent: nullableNumber.describe('Dækningsgrad in percent, as E-Komplet gives it.'),
  hours: z.strictObject({
    budget: nullableNumber.describe('Hours in the budget.'),
    expected: nullableNumber.describe('Expected hours (forventede værdier).'),
    registered: z.number().describe('Hours registered on the project.'),
    registeredNotBilled: z.number().describe('Registered hours not yet billed.'),
    overBudget: nullableNumber.describe('Registered minus budget hours; positive means over budget. Null without a budget.'),
  }),
  budget: z.strictObject({
    costTotal: nullableNumber,
    materialsCost: nullableNumber,
    salaryCost: nullableNumber,
    salesTotal: nullableNumber,
  }),
  expected: z.strictObject({
    turnover: nullableNumber,
    purchases: nullableNumber,
    labour: nullableNumber,
  }),
  invoiceCount: z.number().int(),
  purchaseInvoiceCount: z.number().int(),
  worksheetCount: z.number().int(),
};

function sumHours(rows: readonly Row[], billed?: boolean): number {
  let total = 0;
  for (const row of rows) {
    if (billed !== undefined && (row.isBilled === true) !== billed) continue;
    total += num(row.hourSpent) ?? 0;
  }
  return round2(total);
}

function countOf(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

/** One project's economy: budget, expected values and the hours registered, in a fixed form. */
export async function projectEconomy(client: UpstreamClient, input: { projectId: number }) {
  const answer = readAnswer(
    await client.search(`${P}/projects/search`, { id: input.projectId, includeFitterHours: true, page: 1, pageSize: 1 }),
  );
  const project = rowsOf(answer).find(row => num(row.projectID) === input.projectId);
  if (!project) throw new Error('No project with that id on this E-Komplet site.');
  const budget = asObject(project.projectBudget);
  const cost = asObject(budget.projectBudgetCostResponseDTO);
  const sales = asObject(budget.projectBudgetSalesResponseDTO);
  const expected = asObject(project.projectExpectedValues);
  const hours = Array.isArray(project.fitterHours) ? project.fitterHours.map(asObject) : [];
  const registered = sumHours(hours);
  const budgetHours = num(cost.fitterHoursTotal);
  return {
    projectId: String(input.projectId),
    reference: text(project.reference),
    name: text(project.projectName),
    customerId: idOf(project.customerID),
    isClosed: typeof project.isClosed === 'boolean' ? project.isClosed : null,
    isWorkInProgress: typeof project.isWorkInProgress === 'boolean' ? project.isWorkInProgress : null,
    coveragePercent: num(project.coverageInPercent),
    hours: {
      budget: budgetHours,
      expected: num(expected.hoursExpected),
      registered,
      registeredNotBilled: sumHours(hours, false),
      overBudget: budgetHours === null ? null : round2(registered - budgetHours),
    },
    budget: {
      costTotal: num(cost.total),
      materialsCost: num(cost.materials),
      salaryCost: num(cost.salaryTotal),
      salesTotal: num(sales.total),
    },
    expected: {
      turnover: num(expected.totalTurnOverExp),
      purchases: num(expected.totalPurchases),
      labour: num(expected.totalLaborExp),
    },
    invoiceCount: countOf(project.invoiceIDs),
    purchaseInvoiceCount: countOf(project.purchaseOrderIDs),
    worksheetCount: countOf(project.worksheetIDs),
  };
}

/* ------------------------------------------------------------------ hours */

const hourGroup = z.strictObject({
  id: z.string().nullable().describe('Employee id or project id.'),
  label: z.string().nullable().describe('Employee name or project number and name.'),
  hours: z.number(),
  registrations: z.number().int(),
  notApproved: z.number().describe('Hours not yet approved.'),
});

export const hoursSummaryShape = {
  fromDate: z.string(),
  toDate: z.string(),
  groupBy: z.enum(['employee', 'project']),
  totalHours: z.number(),
  registrations: z.number().int(),
  groups: z.array(hourGroup).describe('Largest first.'),
  truncated: z.boolean().describe('True when there were more registrations than could be read; the sums are then too low.'),
};

/** Hours registered in a period, added up per employee or per project. */
export async function hoursSummary(
  client: UpstreamClient,
  input: { fromDate: string; toDate: string; groupBy: 'employee' | 'project'; employeeId?: number; projectId?: number },
) {
  const { rows, truncated } = await listAll(
    client,
    `${P}/paginatedfitterhours`,
    { fromDate: input.fromDate, toDate: input.toDate },
    'pageSize',
  );
  const groups = new Map<string, { id: string | null; label: string | null; hours: number; registrations: number; notApproved: number }>();
  let total = 0;
  let count = 0;
  for (const row of rows) {
    if (input.employeeId !== undefined && num(row.fitterID) !== input.employeeId) continue;
    if (input.projectId !== undefined && num(row.projectID) !== input.projectId) continue;
    const hours = num(row.hours) ?? 0;
    const id = input.groupBy === 'employee' ? idOf(row.fitterID) : idOf(row.projectID);
    const label =
      input.groupBy === 'employee'
        ? text(row.fitterName)
        : [text(row.projectReference), text(row.projectName)].filter(Boolean).join(' ') || null;
    const key = id ?? '';
    const group = groups.get(key) ?? { id, label, hours: 0, registrations: 0, notApproved: 0 };
    group.hours += hours;
    group.registrations += 1;
    if (!text(row.approvedDate)) group.notApproved += hours;
    groups.set(key, group);
    total += hours;
    count += 1;
  }
  return {
    fromDate: input.fromDate,
    toDate: input.toDate,
    groupBy: input.groupBy,
    totalHours: round2(total),
    registrations: count,
    groups: [...groups.values()]
      .map(group => ({ ...group, hours: round2(group.hours), notApproved: round2(group.notApproved) }))
      .sort((a, b) => b.hours - a.hours),
    truncated,
  };
}

export const missingHoursShape = {
  fromDate: z.string(),
  toDate: z.string(),
  minimumHours: z.number(),
  employees: z
    .array(
      z.strictObject({
        employeeId: z.string(),
        name: z.string().nullable(),
        employeeNumber: z.string().nullable(),
        hours: z.number(),
        missing: z.number().describe('Minimum hours minus registered hours.'),
      }),
    )
    .describe('Employees shown in planning (or in the week overview) who registered fewer than the minimum, fewest first.'),
  truncated: z.boolean().describe('True when there were more registrations than could be read; then some may show too few hours.'),
};

/** Employees in planning who registered fewer hours than `minimumHours` in the period. */
export async function missingHours(
  client: UpstreamClient,
  input: { fromDate: string; toDate: string; minimumHours: number },
  today: Date = new Date(),
) {
  const fitters = rowsOf(readAnswer(await client.get(`${P}/fitters`)));
  const { rows, truncated } = await listAll(
    client,
    `${P}/paginatedfitterhours`,
    { fromDate: input.fromDate, toDate: input.toDate },
    'pageSize',
  );
  const perFitter = new Map<number, number>();
  for (const row of rows) {
    const id = num(row.fitterID);
    if (id === null) continue;
    perFitter.set(id, (perFitter.get(id) ?? 0) + (num(row.hours) ?? 0));
  }
  const day = today.toISOString().slice(0, 10);
  const employees = fitters
    .filter(fitter => {
      const id = num(fitter.id);
      if (id === null || id === 1) return false; // id 1 is E-Komplet's shared "common tasks" employee
      const end = typeof fitter.endDate === 'string' ? fitter.endDate.slice(0, 10) : '';
      const start = typeof fitter.startDate === 'string' ? fitter.startDate.slice(0, 10) : '';
      if (end !== '' && end < input.fromDate) return false;
      if (start !== '' && start > input.toDate) return false;
      if (end !== '' && end < day && end < input.toDate) return false;
      return fitter.isPlannable === true || fitter.isShownInHourSummaries === true;
    })
    .map(fitter => {
      const hours = round2(perFitter.get(num(fitter.id) as number) ?? 0);
      return {
        employeeId: String(fitter.id),
        name: text(fitter.name),
        employeeNumber: text(fitter.employeeNumber),
        hours,
        missing: round2(input.minimumHours - hours),
      };
    })
    .filter(entry => entry.hours < input.minimumHours)
    .sort((a, b) => a.hours - b.hours);
  return { fromDate: input.fromDate, toDate: input.toDate, minimumHours: input.minimumHours, employees, truncated };
}

/* ------------------------------------------------------------------ deleting drafts */

const NOT_DRAFT = 'Not deleted: the invoice is not a draft (fakturagrundlag). A booked or sent invoice is never deleted; make a credit note in E-Komplet instead.';
const NO_INVOICE = 'Not deleted: E-Komplet has no invoice with that id on this site.';

/** The invoice as E-Komplet gives it now, or null. Read just before a delete. */
async function invoiceNow(client: UpstreamClient, invoiceId: number): Promise<Row | null> {
  const rows = rowsOf(readAnswer(await client.get(`${P}/invoices/${seg(invoiceId, 'invoiceId')}`)));
  return rows.find(row => num(row.id) === invoiceId) ?? null;
}

/**
 * Delete draft invoices (fakturagrundlag). Each invoice is read just before its delete, and only one E-Komplet gives
 * as a draft (`isDraft: true`) is deleted; anything else is refused before the delete is sent.
 */
export async function deleteDraftInvoices(client: UpstreamClient, input: { items: Array<{ invoiceId: number }> }): Promise<BatchOutcome> {
  const refused = new Set<number>();
  const outcome = await runBatch(input.items, {
    check: uniqueBy(input.items, item => item.invoiceId, 'invoice'),
    sendOne: async ({ invoiceId }, index) => {
      const invoice = await invoiceNow(client, invoiceId);
      if (!invoice) throw new BatchRowNotSentError(NO_INVOICE);
      if (invoice.isDraft !== true) throw new BatchRowNotSentError(NOT_DRAFT);
      const answer = await rowWrite(client.delete(`${P}/invoices`, { invoiceIDs: [invoiceId] }));
      noteRefusal(refused, index, () => writeAnswer(answer));
      return { invoiceId: String(invoiceId), deleted: true };
    },
    describeError,
  });
  return withChangeOutcomes(outcome, refused);
}

/** Runs `read`; when it throws EkompletRefusedError, the row's index is noted as refused (E-Komplet did nothing). */
function noteRefusal(refused: Set<number>, index: number, read: () => unknown): void {
  try {
    read();
  } catch (error) {
    if (error instanceof EkompletRefusedError) refused.add(index);
    throw error;
  }
}

/** Delete lines of draft invoices: each line's invoice is read just before, and must be a draft. */
export async function deleteDraftInvoiceLines(client: UpstreamClient, input: { items: Array<{ lineId: number }> }): Promise<BatchOutcome> {
  const refused = new Set<number>();
  const outcome = await runBatch(input.items, {
    check: uniqueBy(input.items, item => item.lineId, 'line'),
    sendOne: async ({ lineId }, index) => {
      const lines = rowsOf(readAnswer(await client.get(`${P}/invoicelines/${seg(lineId, 'lineId')}`)));
      const line = lines.find(row => num(row.id) === lineId);
      const invoiceId = line ? num(line.invoiceID) : null;
      if (!line || invoiceId === null) throw new BatchRowNotSentError('Not deleted: E-Komplet has no invoice line with that id on this site.');
      const invoice = await invoiceNow(client, invoiceId);
      if (!invoice || invoice.isDraft !== true) throw new BatchRowNotSentError(NOT_DRAFT);
      const answer = await rowWrite(client.delete(`${P}/invoicelines`, [lineId]));
      noteRefusal(refused, index, () => writeAnswer(answer));
      return { lineId: String(lineId), invoiceId: String(invoiceId), deleted: true };
    },
    describeError,
  });
  return withChangeOutcomes(outcome, refused);
}
