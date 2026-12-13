import { z } from 'zod/v4';
import { ActAsRefusedError } from '../act-as.js';
import { BatchRowNotSentError, rowWrite, runBatch, type BatchOutcome } from '../batch.js';
import { formatUnknownError, nestedFailuresAsStatus } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import { API_PREFIX, type QueryValue, type UpstreamClient } from './client.js';
import { currentActAs, redactInScope } from './policy.js';

/**
 * Shared helpers for the E-Komplet API (version 4).
 *
 * - Every list is paged: `page` (from 1) and `pagesize` (at most 1000). A tool passes one page on, with `total` and
 *   `nextPage` as E-Komplet gives them; the summarising tools read at most MAX_PAGES pages and say when there was more.
 * - Every successful body goes through nestedFailuresAsStatus: the error texts E-Komplet puts in a successful body
 *   (`errorMessage`, `validationErrors` and the like) are reduced to our own fixed text.
 * - A change E-Komplet answers with `hasErrors: true` and nothing done is refused (EkompletRefusedError); with
 *   something done, the answer is passed on with a warning not to repeat the call.
 */

export const P = API_PREFIX;

export type Row = Record<string, unknown>;

export const MAX_PAGES = 20;
export const SUMMARY_PAGE_SIZE = 1000;

export function asObject(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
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
 * A successful read, with failures inside it as our own text. An answer with `hasErrors: true` is refused
 * (EkompletReadFailedError), whatever data it has, so no tool passes on or sums up an answer E-Komplet said failed.
 */
export function readAnswer(value: unknown): unknown {
  if (asObject(value).hasErrors === true) throw new EkompletReadFailedError();
  return nestedFailuresAsStatus(value);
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
    if (asObject(body).hasErrors === true) throw new EkompletReadFailedError();
  }
  return file;
}

/** Our text when E-Komplet answered a change with an error inside a successful answer and did nothing. */
export const REFUSED_TEXT =
  'E-Komplet did not accept the change: its answer reported an error and nothing done. Check the ids (do they exist on this site?) and the required fields, then try again.';

/** Our text when E-Komplet carried out a change but reported a problem next to it. */
export const DONE_WITH_PROBLEM_TEXT =
  'E-Komplet carried out the change but reported a problem next to it. Do not repeat the call; check the record in E-Komplet.';

/**
 * E-Komplet answered a change with `hasErrors: true` and nothing done. It is a row that was not carried out
 * (BatchRowNotSentError), so a batch marks the row `failed`; outside a batch it is an ordinary error with our text.
 */
export class EkompletRefusedError extends BatchRowNotSentError {
  constructor() {
    super(REFUSED_TEXT);
    this.name = 'EkompletRefusedError';
  }
}

function nonEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as object).length > 0;
  return true;
}

/** The answer to a change: refused, passed on, or passed on with a warning. */
export function writeAnswer(value: unknown): unknown {
  const answer = asObject(value);
  if (answer.hasErrors === true) {
    const done = nonEmpty(answer.data) || nonEmpty(answer.successObjects);
    if (!done) throw new EkompletRefusedError();
    return { warning: DONE_WITH_PROBLEM_TEXT, answer: nestedFailuresAsStatus(value) };
  }
  // A plain `false` from an endpoint that answers true or false (a PATCH) means it did not do it.
  if (answer.data === false && Object.hasOwn(answer, 'hasErrors')) throw new EkompletRefusedError();
  return nestedFailuresAsStatus(value);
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

/** One field filter as E-Komplet's list endpoints take it (searchAttribute, searchOperator, search). */
export const filterSchema = z
  .strictObject({
    field: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9_.]{0,63}$/)
      .describe('The field to filter on, by its E-Komplet name (for example ProjectReference, CustomerName, ID).'),
    operator: z.enum(SEARCH_OPERATORS).optional().describe('Default Equals. In and NotIn take a comma-separated list.'),
    value: z.string().max(500).optional().describe('The value to compare with; not needed for IsNull and IsNotNull.'),
  })
  .describe('Filter on one field.');

export type Filter = z.infer<typeof filterSchema>;

export const periodShape = {
  fromDate: dateSchema.optional().describe('From this date (YYYY-MM-DD).'),
  toDate: dateSchema.optional().describe('To and including this date (YYYY-MM-DD).'),
  updatedAfter: dateTimeSchema.optional().describe('Only rows changed after this time.'),
};

/** The query of a paged list: page and size, a period, and a filter when the endpoint takes one. */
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
): Record<string, QueryValue> {
  return {
    page: input.page ?? 1,
    [sizeName]: input.pageSize ?? 100,
    fromDate: input.fromDate ? `${input.fromDate}T00:00:00` : undefined,
    toDate: input.toDate ? `${input.toDate}T23:59:59` : undefined,
    updatedAfter: input.updatedAfter,
    searchAttribute: input.filter?.field,
    searchOperator: input.filter ? (input.filter.operator ?? 'Equals') : undefined,
    search: input.filter ? input.filter.value : input.search,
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
 * A batch over one of E-Komplet's list endpoints (POST, PUT or PATCH with a list in the body). Each row is sent as a
 * list of one, so its outcome is certain: E-Komplet's answer to a list does not tie an error to its row.
 */
export async function sendRows<I>(
  items: readonly I[],
  send: (row: I) => Promise<unknown>,
  check?: (item: I, index: number) => string | undefined,
): Promise<BatchOutcome> {
  return runBatch(items, {
    ...(check ? { check } : {}),
    // A row refused before the write (a draft check, the person's fitter) is failed, nothing sent; any other error
    // goes through rowWrite, so a 5xx or a lost answer counts as possibly carried out.
    sendOne: async row => {
      let answer: unknown;
      try {
        answer = await send(row);
      } catch (error) {
        if (error instanceof BatchRowNotSentError || actAsRefused(error)) throw error;
        return rowWrite(Promise.reject(error));
      }
      return writeAnswer(answer);
    },
    describeError,
    notSent: actAsRefused,
    stopOn: actAsRefused,
  });
}

/** Refuse a second row with the same key: two rows would change the same record. */
export function uniqueBy<I>(items: readonly I[], key: (item: I) => unknown, what: string) {
  return (item: I, index: number): string | undefined => {
    const value = key(item);
    if (value === undefined || value === null) return undefined;
    return items.findIndex(other => key(other) === value) !== index ? `the same ${what} as an earlier row` : undefined;
  };
}
