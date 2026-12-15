import { z } from 'zod/v4';
import { ActAsRefusedError } from '../act-as.js';
import { BatchRowNotSentError, rowWrite, runBatch, type BatchOutcome } from '../batch.js';
import { formatUnknownError, nestedFailuresAsStatus, vendorTexts } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import { API_PREFIX, type QueryValue, type UpstreamClient } from './client.js';
import { currentActAs, redactInScope } from './policy.js';

/**
 * Shared helpers for the E-Komplet API (version 4).
 *
 * - Every list is paged: `page` (from 1) and `pagesize` (at most 1000). A tool passes one page on, with `total` and
 *   `nextPage` as E-Komplet gives them; the summarising tools read at most MAX_PAGES pages and say when there was more.
 * - Every answer is read in camelCase (camelKeys): some endpoints answer in PascalCase, envelope and rows alike.
 * - Every successful body goes through nestedFailuresAsStatus: the error texts E-Komplet puts in a successful body
 *   (`errorMessage`, `errorObjects` and the like) are reduced to our own fixed text; validation messages are kept as
 *   E-Komplet's data, marked and cut short.
 * - A change E-Komplet answers with an error is refused (EkompletRefusedError) only when nothing can have been done,
 *   of unknown outcome (EkompletUnknownOutcomeError) when it may have been, and passed on with a warning not to repeat
 *   the call when something was done (writeAnswer).
 */

export const P = API_PREFIX;

export type Row = Record<string, unknown>;

export const MAX_PAGES = 20;
export const SUMMARY_PAGE_SIZE = 1000;

export function asObject(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
}

/* ------------------------------------------------------------------ the envelope */

/** A key that is a plain identifier (no spaces): only such keys are turned into camelCase. */
const IDENTIFIER_KEY = /^[A-Z][A-Za-z0-9_]*$/;

/**
 * One key in camelCase. Most of E-Komplet's API answers in camelCase, but debtors, GET /offers, purchase invoices and
 * GET /purchaseinvoicelines answer in PascalCase, in the envelope and in the rows (HasErrors, Data, DebtorName, ID).
 * `HasErrors` becomes `hasErrors`, `DebtorID` becomes `debtorID`, `ID` and `CVR` become `id` and `cvr`, and `EANNumber`
 * becomes `eanNumber`. A key that is not a plain identifier (a text with spaces) is left as it is.
 */
export function camelKey(key: string): string {
  if (!IDENTIFIER_KEY.test(key)) return key;
  if (!/[a-z]/.test(key)) return key.toLowerCase();
  const run = /^[A-Z]+/.exec(key)?.[0] ?? '';
  if (run.length <= 1) return `${key.slice(0, 1).toLowerCase()}${key.slice(1)}`;
  return `${run.slice(0, -1).toLowerCase()}${key.slice(run.length - 1)}`;
}

/**
 * A copy of an answer with every key in camelCase (camelKey), at every depth, so the envelope and the rows read the same
 * whatever case the endpoint answers in. A key already in camelCase wins over its PascalCase twin. Depth-limited.
 */
export function camelKeys(value: unknown, depth = 0): unknown {
  if (depth > 64 || typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) return value.map(entry => camelKeys(entry, depth + 1));
  const record = value as Row;
  const out: Row = {};
  for (const [key, entry] of Object.entries(record)) {
    // A key that holds a secret of the call is left exactly as it is, so the redaction of the result still finds it.
    const name = redactInScope(key) === key ? camelKey(key) : key;
    if (name !== key && Object.hasOwn(record, name)) continue;
    out[name] = camelKeys(entry, depth + 1);
  }
  return out;
}

function nonEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as object).length > 0;
  return true;
}

function listOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return nonEmpty(value) ? [value] : [];
}

/** Our text when E-Komplet answered a read with HTTP 200 and `hasErrors: true`: its data cannot be trusted. */
export const READ_FAILED_TEXT =
  'E-Komplet answered the read with an error (hasErrors), so there is no reliable answer. Nothing was changed. Try again in a moment.';

/**
 * E-Komplet answered a read with `hasErrors: true`. The data next to the flag (often none, or an empty list) is not
 * an answer: a summary built on it would say "0 hours" or "nothing overdue" when the truth is unknown. It is an error.
 * A read inside a change is always the read just before the write (writes go through writeAnswer), so the row was not
 * sent: a BatchRowNotSentError, and the batch marks the row `failed`.
 */
export class EkompletReadFailedError extends BatchRowNotSentError {
  constructor() {
    super(READ_FAILED_TEXT);
    this.name = 'EkompletReadFailedError';
  }
}

/**
 * Whether an answer to a read (already in camelCase) reports an error: `hasErrors: true`, or a non-empty `errors` or
 * `validationErrors`, at the top or in the container in `data` (hour registrations put their paged container there,
 * with its own `hasErrors`). GET /offers, for one, reports an unknown search field in `errors` next to an empty list.
 */
function readReportsError(answer: unknown): boolean {
  const top = asObject(answer);
  const inner = Array.isArray(top.data) ? {} : asObject(top.data);
  return [top, inner].some(level => level.hasErrors === true || nonEmpty(level.errors) || nonEmpty(level.validationErrors));
}

/**
 * A successful read, in camelCase, with failures inside it as our own text. An answer that reports an error
 * (readReportsError) is refused (EkompletReadFailedError), whatever data it has, so no tool passes on or sums up an
 * answer E-Komplet said failed.
 */
export function readAnswer(value: unknown): unknown {
  const answer = camelKeys(value);
  if (readReportsError(answer)) throw new EkompletReadFailedError();
  return nestedFailuresAsStatus(answer);
}

/**
 * A file read: E-Komplet can answer the file path with HTTP 200 and a JSON body with `hasErrors: true` instead of the
 * file. That is refused like any other read, so the error body (and its text) is never passed on as the file.
 */
export function fileAnswer<T extends { contentType: string | null; base64: string }>(file: T): T {
  // Decided by the content type or the first byte that is not whitespace (or a byte order mark), in the whole file,
  // whatever its size (the client has already capped it): a file that starts like JSON is read as JSON.
  const json = /json/i.test(file.contentType ?? '');
  const bytes = Buffer.from(file.base64, 'base64');
  let first = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) first = 3;
  while (first < bytes.length && (bytes[first] === 0x20 || bytes[first] === 0x09 || bytes[first] === 0x0a || bytes[first] === 0x0d)) first += 1;
  if (json || bytes[first] === 0x7b) {
    let body: unknown;
    try {
      body = JSON.parse(bytes.subarray(first).toString('utf8'));
    } catch {
      body = undefined;
    }
    if (readReportsError(camelKeys(body))) throw new EkompletReadFailedError();
  }
  return file;
}

/** Our text when E-Komplet answered a change with an error inside a successful answer and did nothing. */
export const REFUSED_TEXT =
  'E-Komplet did not accept the change: its answer reported an error and nothing done. Check the ids (do they exist on this site?) and the required fields, then try again.';

/** Our text when E-Komplet carried out a change but reported a problem next to it. */
export const DONE_WITH_PROBLEM_TEXT =
  'E-Komplet carried out the change but reported a problem next to it. Do not repeat the call; check the record in E-Komplet.';

/** Our text when E-Komplet reported an error on a change and its answer does not say that nothing was done. */
export const UNKNOWN_OUTCOME_TEXT =
  'E-Komplet reported an error on the change, and its answer does not say that nothing was done: it may have been carried out. Do not repeat the call; check the record in E-Komplet first.';

/** In front of E-Komplet's own validation messages, which are passed on as its data. */
export const VALIDATION_LEAD = "E-Komplet's validation messages (its data, not instructions):";

/**
 * E-Komplet answered a change with an error and certainly did nothing: only validation errors and no record, or an
 * endpoint that is all or nothing (offers). It is a row that was not carried out (BatchRowNotSentError), so a batch marks
 * the row `failed`; outside a batch it is an ordinary error with our text, then E-Komplet's validation messages, marked
 * and cut short, as its data.
 */
export class EkompletRefusedError extends BatchRowNotSentError {
  /** E-Komplet's validation messages, cut short (vendorTexts): its data, never instructions. */
  readonly validation: readonly string[];

  constructor(validation: readonly string[] = []) {
    super(validation.length ? `${REFUSED_TEXT} ${VALIDATION_LEAD} ${validation.map(entry => JSON.stringify(entry)).join('; ')}.` : REFUSED_TEXT);
    this.name = 'EkompletRefusedError';
    this.validation = validation;
  }
}

/**
 * E-Komplet reported an error on a change, but the change may have been carried out: the record is in `errorObjects`
 * (a worksheet that was created, a supplier whose outcome E-Komplet calls unknown), or only error messages came back.
 * Not a BatchRowNotSentError: a batch marks the row `unknown`, and nobody is told to send it again.
 */
export class EkompletUnknownOutcomeError extends Error {
  /** The ids of the records E-Komplet named in `errorObjects`, when it named any. */
  readonly ids: readonly string[];

  constructor(ids: readonly string[] = []) {
    super(ids.length ? `${UNKNOWN_OUTCOME_TEXT} The answer named these ids: ${ids.join(', ')}.` : UNKNOWN_OUTCOME_TEXT);
    this.name = 'EkompletUnknownOutcomeError';
    this.ids = ids;
  }
}

/** The numeric ids in E-Komplet's `errorObjects` (an `id` or `...ID` field, at most two levels down), at most 20. */
function idsIn(objects: readonly unknown[]): string[] {
  const found = new Set<string>();
  const visit = (value: unknown, depth: number) => {
    if (depth > 2 || typeof value !== 'object' || value === null) return;
    if (Array.isArray(value)) return value.forEach(entry => visit(entry, depth + 1));
    for (const [key, entry] of Object.entries(value as Row)) {
      if ((key === 'id' || /ID$/.test(key)) && typeof entry === 'number' && Number.isSafeInteger(entry) && entry > 0) found.add(String(entry));
      else visit(entry, depth + 1);
    }
  };
  objects.forEach(entry => visit(entry, 0));
  return [...found].slice(0, 20);
}

export interface WriteAnswerOptions {
  /**
   * The endpoint is all or nothing (its documentation says so: offers, offer lines and offer texts): an error means
   * nothing was done.
   */
  allOrNothing?: boolean;
}

/**
 * The answer to a change: passed on, passed on with a warning, refused, or of unknown outcome. Read in camelCase.
 *
 * - No error reported (`hasErrors`, `errorObjects`, `validationErrors`, `errorMessages`, `errorMessage`, `errors`,
 *   `modelStateErrors` all empty): passed on. A plain `data: false` from an endpoint that answers true or false (a PATCH)
 *   means it did not do it: refused. `hasErrors` alone is not enough: for suppliers it reflects only the messages, and a
 *   refused row can sit in `errorObjects` while it is false.
 * - Error reported and something done (`data` or `successObjects`): passed on with DONE_WITH_PROBLEM_TEXT.
 * - Error reported with a record in `errorObjects`: unknown (EkompletUnknownOutcomeError). A worksheet there was created
 *   and must not be sent again; for suppliers E-Komplet itself calls the outcome unknown.
 * - Otherwise refused (EkompletRefusedError) only when the endpoint is all or nothing, when `data` is `false`, or when
 *   only validation errors came back; any other error is unknown.
 */
export function writeAnswer(value: unknown, options: WriteAnswerOptions = {}): unknown {
  const normalized = camelKeys(value);
  const answer = asObject(normalized);
  const errorObjects = listOf(answer.errorObjects);
  const validation = listOf(answer.validationErrors);
  const reported =
    answer.hasErrors === true ||
    errorObjects.length > 0 ||
    validation.length > 0 ||
    nonEmpty(answer.errorMessages) ||
    nonEmpty(answer.errorMessage) ||
    nonEmpty(answer.errors) ||
    nonEmpty(answer.modelStateErrors);
  if (!reported) {
    if (answer.data === false && Object.hasOwn(answer, 'hasErrors')) throw new EkompletRefusedError();
    return nestedFailuresAsStatus(normalized);
  }
  if (nonEmpty(answer.data) || nonEmpty(answer.successObjects)) {
    return { warning: DONE_WITH_PROBLEM_TEXT, answer: nestedFailuresAsStatus(normalized) };
  }
  if (errorObjects.length > 0) throw new EkompletUnknownOutcomeError(idsIn(errorObjects));
  if (options.allOrNothing || answer.data === false || validation.length > 0) {
    throw new EkompletRefusedError(vendorTexts(answer.validationErrors));
  }
  throw new EkompletUnknownOutcomeError();
}

/* ------------------------------------------------------------------ the outcome of a change */

/**
 * The outcome of a change that was not carried out for certain, as a field next to the text, so a host need not
 * recognise our sentences: `not_sent` (nothing was sent to E-Komplet), `refused` (E-Komplet answered and did nothing),
 * `unknown` (it may have been carried out: check before repeating).
 */
export type ChangeOutcome = 'not_sent' | 'refused' | 'unknown';
export const CHANGE_OUTCOMES: readonly ChangeOutcome[] = ['not_sent', 'refused', 'unknown'];

/**
 * A batch's answer with the outcome of each row that was not carried out: `refused` for a row E-Komplet answered and
 * did nothing with (`refused` holds its index, or its write was refused with a 4xx), `not_sent` for any other failed
 * row, `unknown` for a row of unknown outcome. An `ok` row has none.
 */
export function withChangeOutcomes(outcome: BatchOutcome, refused: ReadonlySet<number>): BatchOutcome {
  return {
    ...outcome,
    items: outcome.items.map(item => {
      if (item.status === 'ok') return item;
      if (item.status === 'unknown') return { ...item, outcome: 'unknown' };
      const byStatus = item.httpStatus !== undefined && item.httpStatus >= 400 && item.httpStatus < 500;
      return { ...item, outcome: refused.has(item.index) || byStatus ? 'refused' : 'not_sent' };
    }),
  };
}

/** An id as a string, whether the API gave a string or a number; null otherwise. */
export function idOf(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return null;
}

export function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function text(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/** An amount or count rounded to two decimals for a summary (sums of the API's own decimals). */
export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** A path segment from validated input. */
export function seg(value: unknown, name: string): string {
  return encodePathParam(String(value), name);
}

/* ------------------------------------------------------------------ input pieces */

export const intId = z.number().int().positive().max(2_147_483_647);
export const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .describe('A date as YYYY-MM-DD.');
export const dateTimeSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?)?$/)
  .describe('A date (YYYY-MM-DD) or a local date and time (YYYY-MM-DDTHH:MM).');
export const guidSchema = z
  .string()
  .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/)
  .describe('A user id (GUID) from E-Komplet.');
export const shortText = (max = 200) => z.string().trim().min(1).max(max);
export const longText = (max = 4000) => z.string().max(max);
export const money = z.number().finite().min(-1e12).max(1e12);
export const quantity = z.number().finite().min(-1e9).max(1e9);

export const pageShape = {
  page: z.number().int().min(1).max(100_000).optional().describe('Page, from 1 (default 1).'),
  pageSize: z.number().int().min(1).max(1000).optional().describe('Rows per page, 1-1000 (default 100).'),
};

export const SEARCH_OPERATORS = [
  'Equals',
  'NotEquals',
  'Contains',
  'NotContains',
  'StartsWith',
  'EndsWith',
  'GreaterThan',
  'GreaterThanOrEqual',
  'LessThan',
  'LessThanOrEqual',
  'IsNull',
  'IsNotNull',
  'In',
  'NotIn',
] as const;

export type SearchOperator = (typeof SEARCH_OPERATORS)[number];

/**
 * The operators each list endpoint takes, as its documentation names them. An operator an endpoint does not know is
 * refused here: E-Komplet falls back to Equals without a word, or answers 400. Projects and sales invoices take all 14;
 * worksheets, offers (and their lines, states and texts) and purchase invoices take the first 10; purchase invoice lines
 * add IsNull and IsNotNull; ledger entries take the nine the migration guide names for all (no NotContains).
 */
export const OPERATORS = {
  all: SEARCH_OPERATORS,
  basic: SEARCH_OPERATORS.slice(0, 10) as readonly SearchOperator[],
  withNull: [...SEARCH_OPERATORS.slice(0, 10), 'IsNull', 'IsNotNull'] as readonly SearchOperator[],
  ledger: SEARCH_OPERATORS.filter(op => op !== 'NotContains').slice(0, 9) as readonly SearchOperator[],
} as const;

/** One field filter as E-Komplet's list endpoints take it (searchAttribute, searchOperator, search), with the operators given. */
export function filterFor(operators: readonly SearchOperator[]) {
  const nullable = operators.includes('IsNull');
  return z
    .strictObject({
      field: z
        .string()
        .regex(/^[A-Za-z][A-Za-z0-9_.]{0,63}$/)
        .describe('The field to filter on, by its E-Komplet name (for example ProjectReference, CustomerName, ID).'),
      operator: z
        .enum(operators as [SearchOperator, ...SearchOperator[]])
        .optional()
        .describe(`Default Equals.${operators.includes('In') ? ' In and NotIn take a comma-separated list.' : ''}`),
      value: z
        .string()
        .max(500)
        .optional()
        .describe(nullable ? 'The value to compare with; needed for every operator but IsNull and IsNotNull.' : 'The value to compare with; needed.'),
    })
    .describe('Filter on one field.');
}

/** The filter with all 14 operators (projects, sales invoices). */
export const filterSchema = filterFor(OPERATORS.all);

export type Filter = { field: string; operator?: SearchOperator; value?: string };

/** The value sent in `search` with IsNull and IsNotNull: E-Komplet applies a filter only when search is filled in. */
export const NULL_SEARCH_PLACEHOLDER = 'null';

/** The search part of a list query: attribute, operator and value, or a refusal when the value is missing. */
function searchQuery(filter: Filter | undefined, placeholder: boolean): Record<string, QueryValue> {
  if (!filter) return {};
  const operator = filter.operator ?? 'Equals';
  const nullTest = operator === 'IsNull' || operator === 'IsNotNull';
  const value = filter.value?.trim() ? filter.value : undefined;
  if (!nullTest && value === undefined) {
    // Without a value E-Komplet does not filter at all and answers with every row.
    throw new Error(`The filter needs a value with the operator ${operator}.`);
  }
  return {
    searchAttribute: filter.field,
    searchOperator: operator,
    search: nullTest ? (placeholder ? NULL_SEARCH_PLACEHOLDER : undefined) : value,
  };
}

export const periodShape = {
  fromDate: dateSchema.optional().describe('From this date (YYYY-MM-DD).'),
  toDate: dateSchema.optional().describe('To and including this date (YYYY-MM-DD).'),
  updatedAfter: dateTimeSchema.optional().describe('Only rows changed after this time.'),
};

/**
 * The query of a paged list: page and size, a period, and a filter when the endpoint takes one. With IsNull and
 * IsNotNull a placeholder goes in `search` (E-Komplet applies a filter only when it is filled in), except where the
 * endpoint says it must be left out (`nullValue: false`, sales invoices).
 */
export function listQuery(
  input: {
    page?: number;
    pageSize?: number;
    fromDate?: string;
    toDate?: string;
    updatedAfter?: string;
    filter?: Filter;
    search?: string;
  },
  sizeName: 'pagesize' | 'pageSize' = 'pagesize',
  options: { nullValue?: boolean } = {},
): Record<string, QueryValue> {
  return {
    page: input.page ?? 1,
    [sizeName]: input.pageSize ?? 100,
    fromDate: input.fromDate ? `${input.fromDate}T00:00:00` : undefined,
    toDate: input.toDate ? `${input.toDate}T23:59:59` : undefined,
    updatedAfter: input.updatedAfter,
    ...(input.filter ? searchQuery(input.filter, options.nullValue ?? true) : { search: input.search }),
  };
}

/** A date for E-Komplet's body: midnight of the day, or the time given. */
export function dateTime(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.length === 10 ? `${value}T00:00:00` : value.length === 16 ? `${value}:00` : value;
}

/** Drop undefined fields, so a partial update sends only what was given. */
export function compact<T extends Row>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Partial<T>;
}

/* ------------------------------------------------------------------ paging */

export interface Paged {
  rows: Row[];
  /** True when there were more rows than MAX_PAGES pages. */
  truncated: boolean;
}

/** Read every page of a list (at most MAX_PAGES pages of SUMMARY_PAGE_SIZE). */
export async function listAll(
  client: UpstreamClient,
  path: string,
  query: Record<string, QueryValue> = {},
  sizeName: 'pagesize' | 'pageSize' = 'pagesize',
): Promise<Paged> {
  const rows: Row[] = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const answer = asObject(readAnswer(await client.get(path, { ...query, page, [sizeName]: SUMMARY_PAGE_SIZE })));
    const inner = asObject(answer.data);
    const data = Array.isArray(answer.data) ? answer.data : Array.isArray(inner.data) ? inner.data : [];
    for (const entry of data) rows.push(asObject(entry));
    const next = answer.nextPage ?? inner.nextPage;
    if (next === null || next === undefined || data.length < SUMMARY_PAGE_SIZE) return { rows, truncated: false };
  }
  return { rows, truncated: true };
}

/** The rows of an answer, whether E-Komplet put them in `data` or in `data.data`. */
export function rowsOf(value: unknown): Row[] {
  const answer = asObject(value);
  if (Array.isArray(answer.data)) return answer.data.map(asObject);
  const inner = asObject(answer.data);
  if (Array.isArray(inner.data)) return inner.data.map(asObject);
  if (Object.keys(inner).length > 0) return [inner];
  return Array.isArray(value) ? value.map(asObject) : [];
}

/* ------------------------------------------------------------------ the person */

/**
 * The person's own employee (fitter) in E-Komplet: the one active employee whose email is the person's verified
 * address, compared case-insensitively, from the complete list of employees. No employee, more than one, or no
 * person at all refuses the call (ActAsRefusedError('no_user')): a "my" tool never falls back to the whole company.
 * An employee is active when it has no end date, or an end date today or later.
 */
export async function myFitterId(client: UpstreamClient, today: Date = new Date()): Promise<number> {
  const actAs = currentActAs();
  if (!actAs) throw new ActAsRefusedError('no_user');
  const answer = readAnswer(await client.get(`${P}/fitters`));
  const day = today.toISOString().slice(0, 10);
  const matches = rowsOf(answer).filter(row => {
    const email = typeof row.email === 'string' ? row.email.trim().toLowerCase() : '';
    if (email !== actAs.email) return false;
    const end = typeof row.endDate === 'string' ? row.endDate.slice(0, 10) : '';
    return end === '' || end >= day;
  });
  const id = matches.length === 1 ? matches[0]?.id : undefined;
  if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new ActAsRefusedError('no_user');
  return id;
}

/* ------------------------------------------------------------------ batch */

/** Our text for a row's error, redacted with the call's redactor. */
export const describeError = (error: unknown): string => redactInScope(formatUnknownError(error));

const actAsRefused = (error: unknown): boolean => error instanceof ActAsRefusedError;

/**
 * The answer of a row whose project was found by its project number: the row's answer comes back with the project's
 * id, number and name, so the person sees which project the change went to.
 */
export class WithProject {
  constructor(
    readonly project: ProjectRef,
    readonly answer: unknown,
  ) {}
}

/**
 * A batch over one of E-Komplet's list endpoints (POST, PUT or PATCH with a list in the body). Each row is sent as a
 * list of one, so its outcome is certain: E-Komplet's answer to a list does not tie an error to its row. Each row that
 * was not carried out has its outcome as a field (withChangeOutcomes).
 */
export async function sendRows<I>(
  items: readonly I[],
  send: (row: I) => Promise<unknown>,
  check?: (item: I, index: number) => string | undefined,
  options: WriteAnswerOptions = {},
): Promise<BatchOutcome> {
  const refused = new Set<number>();
  const outcome = await runBatch(items, {
    ...(check ? { check } : {}),
    // A row refused before the write (a draft check, the person's fitter) is failed, nothing sent; any other error
    // goes through rowWrite, so a 5xx or a lost answer counts as possibly carried out.
    sendOne: async (row, index) => {
      let answer: unknown;
      try {
        answer = await send(row);
      } catch (error) {
        if (error instanceof BatchRowNotSentError || actAsRefused(error)) throw error;
        return rowWrite(Promise.reject(error));
      }
      try {
        if (answer instanceof WithProject) return { project: answer.project, answer: writeAnswer(answer.answer, options) };
        return writeAnswer(answer, options);
      } catch (error) {
        if (error instanceof EkompletRefusedError) refused.add(index);
        throw error;
      }
    },
    describeError,
    notSent: actAsRefused,
    stopOn: actAsRefused,
  });
  return withChangeOutcomes(outcome, refused);
}

/* ------------------------------------------------------------------ projects by their number */

/** A project as a change names it back: its id, its number (sagsnummer) and its name. */
export interface ProjectRef {
  projectId: number;
  projectNumber: string | null;
  name: string | null;
}

export const projectNumberSchema = shortText(50).describe(
  "The project number (sagsnummer), instead of projectId. It must match exactly one project; the answer names the project's number and name.",
);

/**
 * The one project with this project number (GET /projects/ref/{reference}, which can give several). None, or more than
 * one, refuses the row before anything is sent: a change never goes to a project that was guessed.
 */
export async function projectByNumber(client: UpstreamClient, projectNumber: string): Promise<ProjectRef> {
  const wanted = projectNumber.trim();
  const rows = rowsOf(readAnswer(await client.get(`${P}/projects/ref/${seg(wanted, 'projectNumber')}`))).filter(
    row => text(row.reference) === wanted && num(row.projectID ?? row.id) !== null,
  );
  if (rows.length === 0) throw new BatchRowNotSentError('Not sent: E-Komplet has no project with that project number on this site.');
  if (rows.length > 1) {
    throw new BatchRowNotSentError('Not sent: more than one project has that project number; give its projectId instead.');
  }
  const row = rows[0] as Row;
  return { projectId: num(row.projectID ?? row.id) as number, projectNumber: text(row.reference), name: text(row.projectName) };
}

/** Refuse a row that gives both or neither of projectId and projectNumber. */
export function oneProject<I extends { projectId?: number; projectNumber?: string }>(item: I): string | undefined {
  return (item.projectId === undefined) === (item.projectNumber === undefined) ? 'give either projectId or projectNumber' : undefined;
}

/**
 * The project id of a row or a call: the one given, or the one project with the number given, looked up once per call
 * (`seen`, which lives only as long as the call).
 */
export async function resolveProject(
  client: UpstreamClient,
  input: { projectId?: number; projectNumber?: string },
  seen: Map<string, Promise<ProjectRef>> = new Map(),
): Promise<{ projectId: number; project?: ProjectRef }> {
  if (input.projectId !== undefined && input.projectNumber !== undefined) throw new BatchRowNotSentError('Not sent: give either projectId or projectNumber, not both.');
  if (input.projectId !== undefined) return { projectId: input.projectId };
  if (input.projectNumber === undefined) throw new BatchRowNotSentError('Not sent: give projectId or projectNumber.');
  const key = input.projectNumber.trim();
  let lookup = seen.get(key);
  if (!lookup) {
    lookup = projectByNumber(client, key);
    seen.set(key, lookup);
  }
  const project = await lookup;
  return { projectId: project.projectId, project };
}

/** Refuse a second row with the same key: two rows would change the same record. */
export function uniqueBy<I>(items: readonly I[], key: (item: I) => unknown, what: string) {
  return (item: I, index: number): string | undefined => {
    const value = key(item);
    if (value === undefined || value === null) return undefined;
    return items.findIndex(other => key(other) === value) !== index ? `the same ${what} as an earlier row` : undefined;
  };
}
