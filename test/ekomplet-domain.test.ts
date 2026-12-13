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

describe('a change keeps what it does not name', () => {
  it('reads an hour registration and changes only the hours', async () => {
    const { gw, fetchImpl } = gateway(url =>
      url.pathname.endsWith('/fitterhours/query')
        ? { data: { data: [{ id: 9, fitterID: 4, projectID: 1, categoryID: 2, hours: 7.5, hourRate: 450, note: 'Tavle', date: '2026-11-23T00:00:00' }] } }
        : { data: [{ fitterHourID: 9 }] },
    );
    const result = await gw.callTool('update_hours', { items: [{ hourId: 9, hours: 6 }] });
    expect(result.structuredContent).toMatchObject({ ok: 1 });
    const post = fetchImpl.mock.calls.find(c => (c[1] as RequestInit).method === 'POST' && String(c[0]).endsWith('/fitterhours'));
    expect(JSON.parse(String(post?.[1]?.body))).toEqual([
      { fitterHourID: 9, date: '2026-11-23T00:00:00', fitterID: 4, projectID: 1, fitterCategoryID: 2, count: 6, hourRate: 450, note: 'Tavle' },
    ]);
  });

  it('corrects only the person’s own registration, and not an approved one', async () => {
    const fitters = { data: [{ id: 4, email: EMAIL }] };
    const hour = (fitterID: number, approvedDate?: string) => ({ data: { data: [{ id: 9, fitterID, projectID: 1, hours: 7.5, approvedDate }] } });
    for (const [answer, ok] of [[hour(5), 0], [hour(4, '2026-11-30T00:00:00'), 0], [hour(4), 1]] as const) {
      const { gw, calls } = gateway(url => (url.pathname.endsWith('/fitters') ? fitters : url.pathname.endsWith('/query') ? answer : { data: [{}] }));
      const result = await gw.callTool('update_my_hours', { items: [{ hourId: 9, hours: 6 }] }, { actAs: { email: EMAIL } });
      expect(result.structuredContent).toMatchObject({ ok });
      expect(calls().includes('POST /api/v4/fitterhours')).toBe(ok === 1);
    }
  });

  it('changes an invoice line only on its own draft invoice', async () => {
    const line = { data: [{ id: 7, invoiceID: 5, itemName: 'Montage', amount: 2, unitPrice: 650, cost: 300 }] };
    const other = gateway(url => (url.pathname.endsWith('/invoicelines/7') ? line : { data: [{ id: 6, isDraft: true }] }));
    const refused = await other.gw.callTool('update_invoice_lines', { items: [{ lineId: 7, invoiceId: 6, quantity: 3 }] });
    expect(refused.structuredContent).toMatchObject({ failed: 1 });
    expect(other.calls()).not.toContain('PUT /api/v4/invoiceLines');

    const { gw, fetchImpl } = gateway(url =>
      url.pathname.endsWith('/invoicelines/7') ? line : url.pathname.endsWith('/invoices/5') ? { data: [{ id: 5, isDraft: true }] } : { data: [{}] },
    );
    const result = await gw.callTool('update_invoice_lines', { items: [{ lineId: 7, quantity: 3 }] });
    expect(result.structuredContent).toMatchObject({ ok: 1 });
    const put = fetchImpl.mock.calls.find(c => (c[1] as RequestInit).method === 'PUT');
    expect(JSON.parse(String(put?.[1]?.body))).toEqual([{ itemID: 7, invoiceId: 5, name: 'Montage', unitCount: 3, salePrice: 650, cost: 300 }]);
  });

  it('changes the texts only on a draft invoice', async () => {
    const { gw, calls } = gateway(() => ({ data: [{ id: 5, isDraft: false }] }));
    const result = await gw.callTool('update_invoice_texts', { invoiceId: 5, billingNote: 'Aftalt pris' });
    expect(result.isError).toBe(true);
    expect(calls()).toEqual(['GET /api/v4/invoices/5']);
  });

  it('keeps the rest of a project budget', async () => {
    const { gw, fetchImpl } = gateway(url =>
      url.pathname.endsWith('/projects/budgets/1')
        ? { successObjects: [{ projectBudget: { projectBudgetID: 17, projectBudgetCostResponseDTO: { materials: 1000, fitterHoursTotal: 40 }, projectBudgetSalesResponseDTO: { total: 9000, materials: 2000 } } }] }
        : { successObjects: [{}] },
    );
    await gw.callTool('update_project_budget', { projectId: 1, salesMaterials: 2500 });
    const put = fetchImpl.mock.calls.find(c => (c[1] as RequestInit).method === 'PUT');
    expect(JSON.parse(String(put?.[1]?.body))).toEqual({ id: 17, projectID: 1, materialCosts: 1000, totalFitterHours: 40, salesMaterials: 2500 });
  });
});

describe('the overviews', () => {
  it('finds overdue invoices per customer, without drafts, paid ones and credit notes', async () => {
    const past = '2020-01-10T00:00:00';
    const { gw } = gateway(() => ({
      data: [
        { id: 1, customerID: 3, customerName: 'Demobyg ApS', isDraft: false, remainingAmount: 1000, dueDate: past, appendixNumber: 1042 },
        { id: 2, customerID: 3, customerName: 'Demobyg ApS', isDraft: false, remainingAmount: 500, dueDate: '2020-02-10T00:00:00' },
        { id: 3, customerID: 4, isDraft: true, remainingAmount: 9000, dueDate: past },
        { id: 4, customerID: 4, isDraft: false, remainingAmount: 0, dueDate: past },
        { id: 5, customerID: 4, isDraft: false, remainingAmount: -200, dueDate: past },
      ],
    }));
    const result = await gw.callTool('find_overdue_invoices', {});
    expect(result.structuredContent).toMatchObject({ totalRemaining: 1500, invoiceCount: 2, customers: [{ customerId: '3', remaining: 1500, oldestDueDate: '2020-01-10' }] });
  });

  it('finds open projects over their budget hours', async () => {
    const { gw, fetchImpl } = gateway(() => ({
      data: [
        { projectID: 1, reference: '2314', projectBudget: { projectBudgetCostResponseDTO: { fitterHoursTotal: 40 } }, fitterHours: [{ hourSpent: 30 }, { hourSpent: 15 }] },
        { projectID: 2, projectBudget: { projectBudgetCostResponseDTO: { fitterHoursTotal: 40 } }, fitterHours: [{ hourSpent: 10 }] },
        { projectID: 3, fitterHours: [{ hourSpent: 10 }] },
      ],
    }));
    const result = await gw.callTool('find_projects_over_budget', {});
    expect(result.structuredContent).toMatchObject({ projects: [{ projectId: '1', registeredHours: 45, overBudget: 5 }], projectsRead: 3, withoutBudget: 1 });
    expect(String(fetchImpl.mock.calls[0]?.[0])).toContain('includeFitterHours=true');
  });

  it('finds offers to follow up', async () => {
    const { gw } = gateway(() => ({
      data: [
        { id: 1, offerNumber: 'T-1', followUpDate: '2020-01-01T00:00:00', active: true },
        { id: 2, followUpDate: '2020-01-01T00:00:00', isWon: true },
        { id: 3, followUpDate: '2999-01-01T00:00:00' },
      ],
    }));
    const result = await gw.callTool('find_offers_to_follow_up', {});
    expect(result.structuredContent).toMatchObject({ offers: [{ offerId: '1', reason: 'follow_up' }] });
  });
});

describe('the key check', () => {
  it('takes an answer with hasErrors as an error, also when it has data', async () => {
    for (const body of [{ hasErrors: true }, { hasErrors: true, data: { name: 'Demofirma ApS' } }]) {
      const { gw } = gateway(() => body);
      const result = await gw.callTool('get_site_info', {});
      expect(result.isError, JSON.stringify(body)).toBe(true);
    }
    const { gw } = gateway(() => ({ data: { name: 'Demofirma ApS', logo: 'x' } }));
    expect((await gw.callTool('get_site_info', {})).structuredContent).toEqual({ name: 'Demofirma ApS' });
  });
});

describe('a read E-Komplet answered with hasErrors', () => {
  const FAILED = { data: [], hasErrors: true, errorMessage: 'Intern fejl for Jane Doe' };

  it('never becomes "0 hours" for the person: the summary is an error', async () => {
    const { gw } = gateway(url =>
      url.pathname.endsWith('/fitters') ? { data: [{ id: 4, email: EMAIL, isPlannable: true }], hasErrors: false } : FAILED,
    );
    const result = await gw.callTool('list_my_hours', { fromDate: '2026-11-23', toDate: '2026-11-29' }, { actAs: { email: EMAIL } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(texts(result).join(' ')).toContain('answered the read with an error');
    expect(texts(result).join(' ')).not.toContain('Jane Doe');
  });

  it('is an error in the summaries, a passed-on list and a list with data next to the flag', async () => {
    for (const [tool, input] of [
      ['find_overdue_invoices', {}],
      ['find_projects_over_budget', {}],
      ['list_employees', {}],
      ['list_customers', {}],
    ] as const) {
      const { gw } = gateway(() => FAILED);
      const result = await gw.callTool(tool, input);
      expect(result.isError, tool).toBe(true);
    }
    const { gw } = gateway(() => ({ data: [{ id: 1, name: 'Demo' }], hasErrors: true }));
    expect((await gw.callTool('list_employees', {})).isError).toBe(true);
  });

  it('stops a change that reads first: nothing is sent', async () => {
    const { gw, calls } = gateway(() => FAILED);
    const result = await gw.callTool('delete_draft_invoices', { items: [{ invoiceId: 5 }] });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ ok: 0, failed: 1, unknown: 0 });
    expect(calls()).toEqual(['GET /api/v4/invoices/5']);
  });
});

describe('a file E-Komplet answered with hasErrors', () => {
  it('is an error, and the error body is never passed on as the file', async () => {
    const { gw } = gateway(() => ({ hasErrors: true, data: null, errorMessage: 'Intern fejl for Jane Doe' }));
    const result = await gw.callTool('get_project_documentation', { projectId: 1 });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(Buffer.from('Jane Doe').toString('base64').slice(0, 8));
    expect(texts(result).join(' ')).not.toContain('Jane Doe');
  });
});

describe('a large file answer with hasErrors', () => {
  it('is an error whatever its size and content type', async () => {
    const big = { hasErrors: true, data: null, errorMessage: 'x'.repeat(1_500_000) };
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(big), { headers: { 'content-type': 'application/octet-stream' } }));
    const gw = createEkompletGateway({ apiKey: KEY, siteName: 'demosite', baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch, maxAttempts: 1 });
    expect((await gw.callTool('get_project_documentation', { projectId: 1 })).isError).toBe(true);
  });
});

describe('a file answer with hasErrors after whitespace', () => {
  it('is an error however much whitespace comes first', async () => {
    for (const lead of ['', ' '.repeat(48), '\uFEFF' + '\r\n\t'.repeat(40)]) {
      const fetchImpl = vi.fn(async () => new Response(`${lead}{"hasErrors":true,"errorMessage":"Intern fejl for Jane Doe"}`, { headers: { 'content-type': 'application/octet-stream' } }));
      const gw = createEkompletGateway({ apiKey: KEY, siteName: 'demosite', baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch, maxAttempts: 1 });
      expect((await gw.callTool('get_project_documentation', { projectId: 1 })).isError, JSON.stringify(lead.slice(0, 4))).toBe(true);
    }
  });
});
