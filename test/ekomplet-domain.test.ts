// E-Komplet specifics: the site header, the draft check before a delete or a line change, the person's own fitter
// found by verified email, errors reported inside a 200 answer, and no bank fields on a new supplier.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEkompletGateway, ekompletToolCatalog } from '../src/gateway.js';
import { API_KEY_HEADER, SITE_NAME_HEADER } from '../src/ekomplet/client.js';
import { BASE, texts } from './helpers.js';

const KEY = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU';
const EMAIL = 'mette.hansen@demobyg.test';
const originalEnv = { ...process.env };
beforeEach(() => {
  process.env.EKOMPLET_ENABLE_WRITES = 'true';
});
afterEach(() => {
  process.env = { ...originalEnv };
});

type Route = (url: URL, init: RequestInit) => unknown;
function gateway(route: Route) {
  const fetchImpl = vi.fn(async (input: string, init: RequestInit) => {
    const body = route(new URL(input), init);
    return Response.json(body ?? { data: [], hasErrors: false });
  });
  const gw = createEkompletGateway({ apiKey: KEY, siteName: 'demosite', baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch, maxAttempts: 1 });
  const calls = () => (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>).map(([u, i]) => `${i.method} ${new URL(u).pathname}`);
  return { gw, fetchImpl, calls };
}

describe('the site', () => {
  it('sends the key and the site name on every request', async () => {
    const { gw, fetchImpl } = gateway(() => ({ data: { id: 1 } }));
    await gw.callTool('get_project', { projectId: 1 });
    const headers = (fetchImpl.mock.calls[0]?.[1] as RequestInit).headers as Record<string, string>;
    expect(headers[API_KEY_HEADER]).toBe(KEY);
    expect(headers[SITE_NAME_HEADER]).toBe('demosite');
  });
});

describe('deleting an invoice', () => {
  it('deletes a draft (fakturagrundlag) after checking it just before', async () => {
    const { gw, calls, fetchImpl } = gateway(url => (url.pathname.endsWith('/invoices/5') ? { data: [{ id: 5, isDraft: true }] } : { data: true }));
    const result = await gw.callTool('delete_draft_invoices', { items: [{ invoiceId: 5 }] });
    expect(result.structuredContent).toMatchObject({ ok: 1 });
    expect(calls()).toEqual(['GET /api/v4/invoices/5', 'DELETE /api/v4/invoices']);
    expect(JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body))).toEqual({ invoiceIDs: [5] });
  });

  it('never deletes a booked invoice: the row fails and nothing is sent', async () => {
    const { gw, calls } = gateway(() => ({ data: [{ id: 5, isDraft: false, status: 'Ikke betalt' }] }));
    const result = await gw.callTool('delete_draft_invoices', { items: [{ invoiceId: 5 }] });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: 0, failed: 1 });
    expect(calls()).toEqual(['GET /api/v4/invoices/5']);
  });

  it('never deletes a line on a booked invoice', async () => {
    const { gw, calls } = gateway(url =>
      url.pathname.endsWith('/invoicelines/7') ? { data: [{ id: 7, invoiceID: 5 }] } : { data: [{ id: 5, isDraft: false }] },
    );
    const result = await gw.callTool('delete_invoice_lines', { items: [{ lineId: 7 }] });
    expect(result.structuredContent).toMatchObject({ failed: 1 });
    expect(calls()).not.toContain('DELETE /api/v4/invoicelines');
  });

  it('adds lines only to a draft', async () => {
    const { gw, calls } = gateway(() => ({ data: [{ id: 5, isDraft: false }] }));
    const result = await gw.callTool('add_invoice_lines', { items: [{ invoiceId: 5, name: 'Montage', quantity: 1, salesPrice: 100 }] });
    expect(result.structuredContent).toMatchObject({ failed: 1 });
    expect(calls().filter(c => c.startsWith('POST'))).toEqual([]);
  });
});

describe('the person’s own hours', () => {
  const fitters = { data: [{ id: 4, email: 'Mette.Hansen@Demobyg.test' }, { id: 5, email: 'old@demobyg.test', endDate: '2020-01-01' }] };

  it('registers hours on the fitter with the verified email', async () => {
    const { gw, fetchImpl } = gateway(url => (url.pathname.endsWith('/fitters') ? fitters : { data: [{ fitterHourID: 1 }] }));
    const result = await gw.callTool('register_my_hours', { items: [{ projectId: 1, date: '2026-11-23', hours: 7.5 }] }, { actAs: { email: EMAIL } });
    expect(result.structuredContent).toMatchObject({ ok: 1 });
    const post = fetchImpl.mock.calls.find(c => (c[1] as RequestInit).method === 'POST');
    expect(JSON.parse(String(post?.[1]?.body))).toEqual([expect.objectContaining({ fitterID: 4, projectID: 1 })]);
  });

  it('refuses without a person, and when no active fitter has the email', async () => {
    const none = gateway(() => fitters);
    const without = await none.gw.callTool('list_my_hours', { fromDate: '2026-11-23', toDate: '2026-11-29' });
    expect(without.isError).toBe(true);
    const ended = await none.gw.callTool('list_my_hours', { fromDate: '2026-11-23', toDate: '2026-11-29' }, { actAs: { email: 'old@demobyg.test' } });
    expect(ended.actAsRefused).toBe('no_user');
    expect(JSON.stringify(ended)).not.toContain('old@');
  });
});

describe('answers that report an error with HTTP 200', () => {
  it('is an error when E-Komplet did nothing, without the vendor text', async () => {
    const { gw } = gateway(() => ({ data: null, hasErrors: true, errorMessage: 'Kunde Jane Doe findes allerede' }));
    const result = await gw.callTool('create_customer', { name: 'Demobyg ApS' });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain('Jane Doe');
  });

  it('warns when some of it was done', async () => {
    const { gw } = gateway(() => ({ successObjects: [{ id: 1 }], errorObjects: [{ id: 2 }], hasErrors: true }));
    const result = await gw.callTool('create_customer', { name: 'Demobyg ApS' });
    expect(result.isError).toBeUndefined();
    expect(texts(result).join(' ')).toMatch(/problem|not all/i);
  });
});

describe('suppliers and money', () => {
  it('has no bank fields on a new supplier', () => {
    const entry = ekompletToolCatalog.find(e => e.name === 'create_supplier')!;
    const fields = Object.keys(entry.inputSchema.properties as object).join(' ').toLowerCase();
    for (const bank of ['iban', 'swift', 'bank', 'account', 'paymenttype', 'flnumber']) expect(fields).not.toContain(bank);
    expect(entry.functions).toEqual(['supplier.create']);
  });

  it('refuses a bank field sent anyway', async () => {
    const { gw, fetchImpl } = gateway(() => ({ data: [{ id: 1 }] }));
    const result = await gw.callTool('create_supplier', { name: 'Demogrossisten A/S', iban: 'DK5000400440116243' });
    expect(result.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('marks role changes, which may include an administrator role', () => {
    expect(ekompletToolCatalog.find(e => e.name === 'change_user_roles')?.functions).toEqual(['user.assign_role', 'user.grant_admin']);
  });
});
