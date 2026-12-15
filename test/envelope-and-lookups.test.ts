// 0.2.0: E-Komplet's envelope read in any case, the outcome of a change as a field, the person's own worksheets, hour
// registrations from an earlier year, projects by their number, filters per endpoint, and the other fixes of 0.2.0.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEkompletGateway, ekompletToolCatalog } from '../src/gateway.js';
import { EkompletClient } from '../src/ekomplet/client.js';
import { REFUSED_TEXT, UNKNOWN_OUTCOME_TEXT, camelKey } from '../src/ekomplet/api.js';
import { BASE, texts } from './helpers.js';

const KEY = `fixture-${'q'.repeat(14)}`;
const EMAIL = 'mette.hansen@demobyg.test';
const FITTERS = { data: [{ id: 4, email: EMAIL }], hasErrors: false };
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
    if (body instanceof Response) return body;
    return Response.json(body ?? { data: [], hasErrors: false });
  });
  const gw = createEkompletGateway({ apiKey: KEY, siteName: 'demosite', baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch, maxAttempts: 1 });
  const calls = () => (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>).map(([u, i]) => ({ method: i.method ?? 'GET', url: new URL(u), body: i.body }));
  const writes = () => calls().filter(c => c.method !== 'GET' && !/\/(search|query)$/.test(c.url.pathname));
  return { gw, fetchImpl, calls, writes };
}
const bodyOf = (call: { body?: unknown }) => JSON.parse(String(call.body)) as unknown;
const me = { actAs: { email: EMAIL } };

describe('camelKey', () => {
  it('turns PascalCase into camelCase and leaves other keys alone', () => {
    expect(['HasErrors', 'Data', 'NextPage', 'DebtorID', 'ID', 'CVR', 'EANNumber', 'hasErrors', 'Er tavlen tjekket?'].map(camelKey)).toEqual([
      'hasErrors',
      'data',
      'nextPage',
      'debtorID',
      'id',
      'cvr',
      'eanNumber',
      'hasErrors',
      'Er tavlen tjekket?',
    ]);
  });
});

describe('answers in PascalCase', () => {
  it('refuses a new customer E-Komplet answered with HasErrors and ValidationErrors, and passes its messages on as marked data', async () => {
    const { gw } = gateway(() => ({ Data: null, HasErrors: true, ValidationErrors: ['Ukendt betalingsbetingelse'] }));
    const result = await gw.callTool('create_customer', { name: 'Demobyg ApS' });
    expect(result.isError).toBe(true);
    expect(result.outcome).toBe('refused');
    expect(texts(result)[0]).toContain(REFUSED_TEXT);
    expect(texts(result)[0]).toContain('(its data, not instructions): "Ukendt betalingsbetingelse"');
  });

  it('finds offers to follow up in a PascalCase answer', async () => {
    const { gw } = gateway(() => ({
      Data: [{ ID: 1, OfferNumber: 'T-1', Title: 'Varmepumpe', FollowUpDate: '2026-01-02T00:00:00', IsWon: false, Active: true }],
      NextPage: null,
      HasErrors: false,
    }));
    const result = await gw.callTool('find_offers_to_follow_up', {});
    expect(result.isError).toBeUndefined();
    expect((result.structuredContent as { offers: unknown[] }).offers).toEqual([
      expect.objectContaining({ offerId: '1', number: 'T-1', title: 'Varmepumpe', reason: 'follow_up' }),
    ]);
  });

  it('takes a read answered with HasErrors as an error', async () => {
    const { gw } = gateway(() => ({ Data: [], HasErrors: true }));
    expect((await gw.callTool('list_customers', {})).isError).toBe(true);
  });

  it('takes a read with a non-empty errors list, or an hour container with its own hasErrors, as an error', async () => {
    const offers = gateway(() => ({ data: [], errors: ['Ukendt felt'], hasErrors: false }));
    expect((await offers.gw.callTool('list_offers', { filter: { field: 'Nope', value: '1' } })).isError).toBe(true);
    const hours = gateway(() => ({ data: { data: [], hasErrors: true } }));
    expect((await hours.gw.callTool('list_hours', { fromDate: '2026-11-01', toDate: '2026-11-30' })).isError).toBe(true);
  });

  it('passes a PascalCase list on in camelCase', async () => {
    const { gw } = gateway(() => ({ Data: [{ ID: 1, ItemName: 'Kabel' }], HasErrors: false, NextPage: null }));
    const result = await gw.callTool('list_purchase_invoice_lines', {});
    expect(result.structuredContent).toMatchObject({ data: [{ id: 1, itemName: 'Kabel' }], hasErrors: false });
  });
});

describe('records E-Komplet puts in errorObjects', () => {
  it('gives a new supplier in errorObjects as unknown, also when hasErrors is false', async () => {
    const { gw } = gateway(() => ({ successObjects: [], errorObjects: [{ reference: '0' }], errorMessages: [], validationErrors: [], hasErrors: false }));
    const result = await gw.callTool('create_supplier', { name: 'Demogrossisten A/S' });
    expect(result.isError).toBe(true);
    expect(result.outcome).toBe('unknown');
    expect(texts(result)[0]).toContain(UNKNOWN_OUTCOME_TEXT);
    expect(texts(result)[0]).not.toContain(REFUSED_TEXT);
  });

  it('marks a worksheet created with an error as unknown, with its id, and never as one to repeat', async () => {
    const { gw } = gateway(() => ({
      successObjects: [],
      errorObjects: [{ workSheetResponseDTO: { id: 77 }, calendarEventsResponse: [] }],
      errorMessages: ['Element 1 fejlede'],
      hasErrors: true,
    }));
    const result = await gw.callTool('create_worksheets', { items: [{ projectId: 1, employeeId: 4 }] });
    expect(result.isError).toBeUndefined();
    const row = (result.structuredContent as { items: Array<{ status: string; outcome?: string; reason?: string }> }).items[0];
    expect(row).toMatchObject({ status: 'unknown', outcome: 'unknown' });
    expect(row?.reason).toContain('77');
    expect(texts(result)[0]).not.toContain('only these may be repeated');
  });

  it('gives a change with only an error message as unknown, and an offer (all or nothing) as refused', async () => {
    const hours = gateway(() => ({ data: null, hasErrors: true, errorMessage: 'Intern fejl' }));
    const result = await hours.gw.callTool('register_hours', { items: [{ employeeId: 4, projectId: 1, date: '2026-11-23', hours: 7.5 }] });
    expect(result.structuredContent).toMatchObject({ unknown: 1, items: [{ status: 'unknown', outcome: 'unknown' }] });
    const offer = gateway(() => ({ data: [], errors: ['Kunden findes ikke'], hasErrors: true }));
    const created = await offer.gw.callTool('create_offer', { customerId: 3, title: 'Ny tavle' });
    expect(created.isError).toBe(true);
    expect(created.outcome).toBe('refused');
  });
});

describe('a project invoice E-Komplet reported an error on', () => {
  it("answers with the project's draft invoices, because the invoice may exist", async () => {
    const { gw, calls } = gateway(url =>
      url.pathname.endsWith('/invoices/project')
        ? { data: null, hasErrors: true, errorMessage: 'Faktura 55 kunne ikke hentes' }
        : { data: [{ id: 55, isDraft: true, price: 1250, date: '2026-12-15T00:00:00' }, { id: 50, isDraft: false }], hasErrors: false },
    );
    const result = await gw.callTool('create_project_invoice', { projectNumber: '2314' });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ draftInvoices: [{ invoiceId: '55', total: 1250 }] });
    expect(texts(result)[0]).toContain('Create Project Invoice');
    const lookup = calls().find(c => c.method === 'GET');
    expect(lookup?.url.searchParams.get('searchAttribute')).toBe('ProjectReference');
    expect(lookup?.url.searchParams.get('search')).toBe('2314');
  });

  it('is an error of unknown outcome when the project has no draft', async () => {
    const { gw } = gateway(url => (url.pathname.endsWith('/invoices/project') ? { data: null, hasErrors: true, errorMessage: 'x' } : { data: [] }));
    const result = await gw.callTool('create_project_invoice', { projectNumber: '2314' });
    expect(result.isError).toBe(true);
    expect(result.outcome).toBe('unknown');
  });
});

describe('the outcome of a change that ended in an error', () => {
  it('is not_sent before anything was sent, refused on a 4xx to the write, unknown on a 5xx', async () => {
    const before = gateway(() => ({ data: true }));
    expect((await before.gw.callTool('update_project', { projectId: 1 })).outcome).toBe('not_sent');
    expect(before.fetchImpl).not.toHaveBeenCalled();
    const refused = gateway(() => new Response('{}', { status: 422 }));
    expect((await refused.gw.callTool('update_project', { projectId: 1, note: 'x' })).outcome).toBe('refused');
    const unknown = gateway(() => new Response('{}', { status: 500 }));
    expect((await unknown.gw.callTool('update_project', { projectId: 1, note: 'x' })).outcome).toBe('unknown');
    const invalid = gateway(() => ({}));
    expect((await invalid.gw.callTool('update_project', { projectId: 'x' })).outcome).toBe('not_sent');
  });

  it('is never on a read', async () => {
    const { gw } = gateway(() => new Response('{}', { status: 500 }));
    const result = await gw.callTool('get_project', { projectId: 1 });
    expect(result.isError).toBe(true);
    expect(result.outcome).toBeUndefined();
  });
});

describe('the person’s own worksheets', () => {
  it('shows only worksheets with the person as responsible employee, whatever E-Komplet sends', async () => {
    const { gw, calls } = gateway(url =>
      url.pathname.endsWith('/fitters')
        ? FITTERS
        : { data: [{ id: 1, responsibleFitterID: '4' }, { id: 2, responsibleFitterID: '5' }, { id: 3 }, { id: 4, responsibleFitterID: null }], nextPage: null },
    );
    const result = await gw.callTool('list_my_worksheets', { fromDate: '2026-11-01', toDate: '2026-11-30' }, me);
    expect(result.isError).toBeUndefined();
    expect((result.structuredContent as { data: Array<{ id: number }> }).data.map(row => row.id)).toEqual([1]);
    expect(result.structuredContent).toMatchObject({ total: 1, nextPage: null });
    const list = calls().find(c => c.url.pathname.endsWith('/worksheets'));
    expect(list?.url.searchParams.get('searchAttribute')).toBeNull();
    expect(list?.url.searchParams.get('fromDate')).toBe('2026-11-01T00:00:00');
  });
});

describe('hour registrations from an earlier year', () => {
  it('looks a registration up by id in every year, so a December registration can be corrected in January', async () => {
    const { gw, calls } = gateway(url =>
      url.pathname.endsWith('/fitters')
        ? FITTERS
        : url.pathname.endsWith('/fitterhours/query')
          ? { data: { data: [{ id: 9, fitterID: 4, projectID: 1, hours: 7.5, date: '2025-12-30T00:00:00' }] } }
          : { data: [{ fitterHourID: 9 }] },
    );
    const result = await gw.callTool('update_my_hours', { items: [{ hourId: 9, hours: 6 }] }, me);
    expect(result.structuredContent).toMatchObject({ ok: 1 });
    const query = calls().find(c => c.url.pathname.endsWith('/fitterhours/query'));
    expect(query?.url.searchParams.get('fromDate')).toBe('2000-01-01T00:00:00');
    expect(query?.url.searchParams.get('toDate')).toBe('2099-12-31T23:59:59');
    await gw.callTool('get_hours', { hourIds: [9] });
    const lookup = calls().filter(c => c.url.pathname.endsWith('/fitterhours/query')).at(-1);
    expect(lookup?.url.searchParams.get('fromDate')).toBe('2000-01-01T00:00:00');
  });
});

describe('a project by its number', () => {
  const byRef = (rows: unknown[]) => (url: URL) =>
    url.pathname.endsWith('/fitters') ? FITTERS : url.pathname.includes('/projects/ref/') ? { data: rows, hasErrors: false } : { data: [{ fitterHourID: 1 }] };

  it('registers hours on the one project with that number, and names it in the answer', async () => {
    const { gw, writes } = gateway(byRef([{ projectID: 31, reference: '2314', projectName: 'Tavleskift' }]));
    const result = await gw.callTool('register_my_hours', { items: [{ projectNumber: '2314', date: '2026-11-23', hours: 7.5 }] }, me);
    expect(result.structuredContent).toMatchObject({ ok: 1, items: [{ result: { project: { projectId: 31, projectNumber: '2314', name: 'Tavleskift' } } }] });
    expect(bodyOf(writes()[0]!)).toEqual([expect.objectContaining({ projectID: 31, fitterID: 4 })]);
  });

  it('sends nothing when no project, or more than one, has the number', async () => {
    for (const rows of [[], [{ projectID: 31, reference: '2314' }, { projectID: 32, reference: '2314' }], [{ projectID: 33, reference: '23140' }]]) {
      const { gw, writes } = gateway(byRef(rows));
      const result = await gw.callTool('register_hours', { items: [{ employeeId: 4, projectNumber: '2314', date: '2026-11-23', hours: 7.5 }] });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ failed: 1, items: [{ status: 'failed', outcome: 'not_sent' }] });
      expect(writes()).toEqual([]);
    }
  });

  it('refuses a row with both or neither of projectId and projectNumber before anything is sent', async () => {
    const { gw, fetchImpl } = gateway(byRef([]));
    const both = await gw.callTool('create_worksheets', { items: [{ projectId: 1, projectNumber: '2314' }] });
    const neither = await gw.callTool('create_worksheets', { items: [{ employeeId: 4 }] });
    for (const result of [both, neither]) {
      expect(result.isError).toBe(true);
      expect(result.outcome).toBe('not_sent');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('finds the project for an upload, the documentation and the quality forms', async () => {
    const { gw, calls } = gateway(url =>
      url.pathname.includes('/projects/ref/') ? { data: [{ projectID: 31, reference: '2314', projectName: 'Tavleskift' }] } : { data: [{ id: 1 }], hasErrors: false },
    );
    const upload = await gw.callTool('upload_project_document', { projectNumber: '2314', fileName: 'foto.jpg', mimeType: 'image/jpeg', fileBase64: 'AAAA' });
    expect(upload.structuredContent).toMatchObject({ project: { projectId: 31 } });
    expect(calls().find(c => c.method === 'POST')?.url.searchParams.get('projectId')).toBe('31');
    const forms = await gw.callTool('list_project_quality_forms', { projectNumber: 2314, metadataOnly: true });
    expect(forms.isError).toBeUndefined();
    expect(calls().some(c => c.url.pathname.endsWith('/QA/metadata/31'))).toBe(true);
  });
});

describe('changing a worksheet', () => {
  it('reads it first and sends its start date and status along, unless new ones are given', async () => {
    const { gw, writes } = gateway(url =>
      url.pathname.endsWith('/worksheets/3') ? { data: [{ id: 3, startDate: '2026-11-23T07:00:00', statusEnum: 'InProgress' }] } : { data: [{ worksheetID: 3 }] },
    );
    const result = await gw.callTool('update_worksheets', { items: [{ worksheetId: 3, description: 'Ny tavle' }] });
    expect(result.structuredContent).toMatchObject({ ok: 1 });
    expect(bodyOf(writes()[0]!)).toEqual([{ worksheetID: 3, startDate: '2026-11-23T07:00:00', status: 1, description: 'Ny tavle' }]);
  });

  it('does not change a worksheet that is completed', async () => {
    const { gw, writes } = gateway(() => ({ data: [{ id: 3, startDate: '2026-11-23T07:00:00', statusEnum: 'Completed' }] }));
    const result = await gw.callTool('update_worksheets', { items: [{ worksheetId: 3, status: 'in_progress' }] });
    expect(result.structuredContent).toMatchObject({ failed: 1, items: [{ outcome: 'not_sent' }] });
    expect(writes()).toEqual([]);
  });
});

describe('filters', () => {
  it('fills in search with IsNull where E-Komplet needs it, and leaves it out on sales invoices', async () => {
    const { gw, calls } = gateway(() => ({ data: [] }));
    await gw.callTool('list_purchase_invoice_lines', { filter: { field: 'ProjectID', operator: 'IsNull' } });
    await gw.callTool('list_invoices', { filter: { field: 'ProjectID', operator: 'IsNull' } });
    const [lines, invoices] = calls();
    expect(lines?.url.searchParams.get('search')).toBe('null');
    expect(invoices?.url.searchParams.get('searchOperator')).toBe('IsNull');
    expect(invoices?.url.searchParams.has('search')).toBe(false);
  });

  it('refuses an operator the endpoint does not know, a filter without a value, and a filter on budgets', async () => {
    const { gw, fetchImpl } = gateway(() => ({ data: [] }));
    expect((await gw.callTool('list_offers', { filter: { field: 'FollowUpDate', operator: 'IsNull' } })).isError).toBe(true);
    expect((await gw.callTool('list_purchase_invoices', { filter: { field: 'ProjectID', operator: 'IsNull' } })).isError).toBe(true);
    expect((await gw.callTool('list_projects', { filter: { field: 'ProjectReference' } })).isError).toBe(true);
    expect((await gw.callTool('list_budgets', { filter: { field: 'ID', value: '1' } })).isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('an invoice line change', () => {
  it("sends the line's item state and dimensions back", async () => {
    const { gw, writes } = gateway(url =>
      url.pathname.endsWith('/invoicelines/7')
        ? { data: [{ id: 7, invoiceID: 5, itemName: 'Montage', amount: 2, unitPrice: 650, itemStateID: 3, dimensionDepartmentID: 11, dimensionCarrierID: 12, dimensionPurposeID: 13 }] }
        : url.pathname.endsWith('/invoices/5')
          ? { data: [{ id: 5, isDraft: true }] }
          : { data: [{ itemID: 7 }] },
    );
    const result = await gw.callTool('update_invoice_lines', { items: [{ lineId: 7, quantity: 3 }] });
    expect(result.structuredContent).toMatchObject({ ok: 1 });
    expect(bodyOf(writes()[0]!)).toEqual([
      expect.objectContaining({ itemID: 7, invoiceId: 5, unitCount: 3, itemStateId: 3, dimensionDepartmentId: 11, dimensionCarrierId: 12, dimensionPurposeId: 13 }),
    ]);
  });
});

describe('bank details', () => {
  it('are left out of the site info and of purchase invoices', async () => {
    const site = gateway(() => ({ data: { name: 'Demofirma ApS', iban: 'DK5000400440116243', swift: 'DABADKKK', fiType: '+71', fiCode: '123' } }));
    expect((await site.gw.callTool('get_site_info', {})).structuredContent).toEqual({ name: 'Demofirma ApS' });
    const purchase = gateway(() => ({ Data: [{ ID: 1, Creditor: 'Demogrossisten', IBAN: 'DK5000400440116243', AccountNumber: '4401162', RegistrationNumber: '0040', Swift: 'X', FiNumber: '1', Total: 10 }] }));
    const result = await purchase.gw.callTool('list_purchase_invoices', {});
    expect(result.structuredContent).toEqual({ data: [{ id: 1, creditor: 'Demogrossisten', total: 10 }] });
  });

  it('are never in the answer of find_suppliers', () => {
    const entry = ekompletToolCatalog.find(e => e.name === 'find_suppliers')!;
    const fields = JSON.stringify(entry.outputSchema).toLowerCase();
    for (const bank of ['iban', 'swift', 'account', 'registration']) expect(fields).not.toContain(bank);
  });
});

describe('uploads', () => {
  it('refuses a file name with a folder, a kind of file not on the list, and a MIME type that does not fit', async () => {
    const { gw, writes } = gateway(() => ({ data: [] }));
    for (const [fileName, mimeType] of [
      ['../foto.jpg', 'image/jpeg'],
      ['mappe/foto.jpg', 'image/jpeg'],
      ['C:foto.jpg', 'image/jpeg'],
      ['program.exe', 'application/octet-stream'],
      ['side.html', 'text/html'],
      ['foto.jpg', 'application/pdf'],
    ] as Array<[string, string]>) {
      const result = await gw.callTool('upload_project_document', { projectId: 1, fileName, mimeType, fileBase64: 'AAAA' });
      expect(result.isError, fileName).toBe(true);
      expect(result.outcome).toBe('not_sent');
    }
    expect(writes()).toEqual([]);
  });
});

describe('employees, contacts and budgets', () => {
  it('changes one field of an employee, keeping number, name and start date, and leaves working hours out', async () => {
    const { gw, writes } = gateway(url =>
      url.pathname.endsWith('/fitters/4')
        ? { data: { id: 4, employeeNumber: '42', name: 'Ole Montør', startDate: '2020-01-01T00:00:00', defaultWorkHours: { Monday: 7.5 }, salaryID: 'L-1' } }
        : { data: { id: 4 } },
    );
    const result = await gw.callTool('update_employee', { employeeId: 4, phone: '12345678' });
    expect(result.isError).toBeUndefined();
    const body = bodyOf(writes()[0]!) as Record<string, unknown>;
    expect(body).toMatchObject({ id: 4, employeeNumber: '42', name: 'Ole Montør', startDate: '2020-01-01T00:00:00', phone: '12345678', salaryID: 'L-1' });
    expect(body).not.toHaveProperty('defaultWorkHours');
  });

  it('keeps the name and email of a contact when only the phone changes', async () => {
    const { gw, writes } = gateway(url =>
      url.pathname.endsWith('/associatedpeople/8') ? { data: { id: 8, name: 'Jens Jensen', email: 'jens@demobyg.test', phone: '1' } } : { data: { id: 8 } },
    );
    await gw.callTool('save_contact', { contactId: 8, phone: '87654321' });
    expect(bodyOf(writes()[0]!)).toEqual({ id: 8, name: 'Jens Jensen', email: 'jens@demobyg.test', phone: '87654321' });
  });

  it('keeps the rest of a budget when only the amount changes, and needs the fields for a new one', async () => {
    const { gw, writes } = gateway(url =>
      url.pathname.endsWith('/budgets/14')
        ? { data: [{ id: 14, description: 'Drift', startDate: '2027-01-01T00:00:00', endDate: '2027-12-31T00:00:00', amount: 100, finAccountID: 13, dimensionDepartmentID: 2 }] }
        : { data: [{ id: 14 }] },
    );
    await gw.callTool('save_budget', { budgetId: 14, amount: 250 });
    expect(bodyOf(writes()[0]!)).toEqual({
      id: 14,
      description: 'Drift',
      startDate: '2027-01-01T00:00:00',
      endDate: '2027-12-31T00:00:00',
      amount: 250,
      finAccountID: 13,
      dimensionDepartmentID: 2,
    });
    const missing = await gw.callTool('save_budget', { amount: 250 });
    expect(missing.isError).toBe(true);
    expect(missing.outcome).toBe('not_sent');
  });
});

describe('finding customers and suppliers', () => {
  const debtors = {
    Data: [
      { ID: 1, DebtorReference: '1001', DebtorName: 'Demobyg ApS', CVR: '12345678', Phone: '+45 70 20 30 40', DebtorBalance: 1250.5, DebtorIsLocked: false },
      { ID: 2, DebtorReference: '1002', DebtorName: 'Andet Firma', CVR: '87654321', Phone: '33 33 33 33' },
    ],
    NextPage: null,
    HasErrors: false,
  };

  it('finds a customer by part of the name, by CVR and by phone, in a fixed form', async () => {
    const { gw } = gateway(() => debtors);
    for (const query of ['demobyg', '12345678', 'DK12345678', '70203040']) {
      const result = await gw.callTool('find_customers', { query });
      expect(result.structuredContent, query).toMatchObject({
        customers: [{ customerId: '1', customerNumber: '1001', name: 'Demobyg ApS', cvr: '12345678', balance: 1250.5, isBlocked: false }],
        more: false,
        truncated: false,
      });
    }
  });

  it('finds a supplier by its free text search', async () => {
    const { gw, calls } = gateway(() => ({ data: [{ id: 8, name: 'Demogrossisten A/S', cvr: '11223344', iban: 'DK5000400440116243' }] }));
    const result = await gw.callTool('find_suppliers', { query: 'grossisten' });
    expect(result.structuredContent).toEqual({
      query: 'grossisten',
      suppliers: [{ supplierId: '8', supplierNumber: null, name: 'Demogrossisten A/S', cvr: '11223344', phone: null, email: null }],
      more: false,
      truncated: false,
    });
    expect(calls()[0]?.url.searchParams.get('search')).toBe('grossisten');
  });

  it('are read tools', () => {
    for (const name of ['find_customers', 'find_suppliers']) expect(ekompletToolCatalog.find(e => e.name === name)?.riskLevel).toBe('read');
  });
});

describe('the rate limit', () => {
  it('gives a 429 back at once without a Retry-After, and waits for one that fits', async () => {
    let calls = 0;
    const sleep = vi.fn(async () => undefined);
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      return new Response('', { status: 429 });
    });
    const client = new EkompletClient({ apiKey: KEY, siteName: 'demosite', baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch, sleep });
    await expect(client.get('/api/v4/projects')).rejects.toThrow(/next minute/);
    expect(calls).toBe(1);
    expect(sleep).not.toHaveBeenCalled();

    let second = 0;
    const retried = new EkompletClient({
      apiKey: KEY,
      siteName: 'demosite',
      baseUrl: BASE,
      sleep,
      fetchImpl: (async () => {
        second += 1;
        return second === 1 ? new Response('', { status: 429, headers: { 'retry-after': '1' } }) : Response.json({ data: [] });
      }) as unknown as typeof fetch,
    });
    await expect(retried.get('/api/v4/projects')).resolves.toEqual({ data: [] });
    expect(second).toBe(2);
  });
});
