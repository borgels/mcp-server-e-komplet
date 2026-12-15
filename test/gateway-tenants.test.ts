import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_KEY_HEADER, EkompletClient, SEARCH_PATHS } from '../src/ekomplet/client.js';
import { createEkompletGateway, ekompletGatewayTools, ekompletToolCatalog, type GatewayJsonObject } from '../src/gateway.js';
import { EKOMPLET_TOOLS } from '../src/tools/ekomplet.js';
import { BASE, auditLines, connect, stubFetch, texts } from './helpers.js';

const originalEnv = { ...process.env };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ekomplet-mcp-'));
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('EKOMPLET_')) {
      delete process.env[name];
    }
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
  rmSync(dir, { recursive: true, force: true });
});

/** Placeholder credentials, built at runtime: long enough to be redacted by value. */
const fakeKey = (label: string) => `${label}-${'x'.repeat(12)}`;
// Keys with no piece of six characters in common: the redactor also removes any such piece of its own key.
const KEY_A = 'alpha-0123456789-kq';
const KEY_B = 'bravo-zyxwvutsrq-MP';
const ENV_KEY = 'envkey-ABCDEFGHIJ-77';

/** Upstream that answers every request with an error body echoing `echo`. */
function echoingFetch(echo: string) {
  return vi.fn(
    async () =>
      new Response(`upstream rejected credentials ${echo}`, { status: 400, headers: { 'content-type': 'text/plain' } }),
  ) as unknown as typeof fetch;
}

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

describe('explicit gateway credentials', () => {
  it('requires apiKey and siteName and ignores the environment', () => {
    process.env.EKOMPLET_API_KEY = ENV_KEY;
    process.env.EKOMPLET_BASE_URL = BASE;

    expect(() => createEkompletGateway({ siteName: 'testsite', baseUrl: BASE } as never)).toThrow(/requires options\.apiKey/);
    expect(() => createEkompletGateway({ apiKey: KEY_A } as never)).toThrow(/requires options\.siteName/);
    expect(() => createEkompletGateway({ apiKey: '  ', siteName: 'testsite', baseUrl: BASE })).toThrow(/requires options\.apiKey/);
    expect(() => createEkompletGateway(undefined as never)).toThrow(/requires options\.apiKey/);
  });

  it('never reads credential variables from process.env, even when they are set', async () => {
    const reads = new Set<string>();
    const env = { ...process.env, EKOMPLET_API_KEY: ENV_KEY, EKOMPLET_BASE_URL: BASE };
    process.env = new Proxy(env, {
      get(target, property, receiver) {
        if (typeof property === 'string') {
          reads.add(property);
        }
        return Reflect.get(target, property, receiver);
      },
    });

    expect(() => createEkompletGateway({ siteName: 'testsite', baseUrl: BASE } as never)).toThrow(/requires options\.apiKey/);

    const fetchImpl = stubFetch({ [`GET ${BASE}/api/v4/projects/ref/i1`]: { body: { id: 'i1' } } });
    const gw = createEkompletGateway({ apiKey: KEY_A, siteName: 'testsite', baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await gw.callTool('get_project', { reference: 'i1' });
    expect(result.isError).toBeUndefined();
    expect(headersOf(fetchImpl.mock.calls[0]?.[1])[API_KEY_HEADER]).toBe(KEY_A);

    expect(reads.has('EKOMPLET_API_KEY')).toBe(false);
    expect(reads.has('EKOMPLET_BASE_URL')).toBe(false);
  });

  it('still reads credentials from the environment in the standalone client', async () => {
    process.env.EKOMPLET_API_KEY = ENV_KEY;
    process.env.EKOMPLET_BASE_URL = BASE;
    process.env.EKOMPLET_SITE_NAME = 'envsite';
    const fetchImpl = vi.fn(async () => Response.json({})) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
    await new EkompletClient({ fetchImpl }).get('/api/v4/projects/ref/1');
    expect(headersOf(fetchImpl.mock.calls[0]?.[1] as RequestInit)[API_KEY_HEADER]).toBe(ENV_KEY);
  });
});

describe('per-instance redaction', () => {
  it('redacts each instance’s own key in its tool results', async () => {
    const a = createEkompletGateway({ apiKey: KEY_A, siteName: 'testsite', baseUrl: BASE, fetchImpl: echoingFetch(KEY_A) });
    const b = createEkompletGateway({ apiKey: KEY_B, siteName: 'testsite', baseUrl: BASE, fetchImpl: echoingFetch(KEY_B) });

    const resultA = texts(await a.callTool('get_project', { reference: 'i1' })).join(' ');
    const resultB = texts(await b.callTool('get_project', { reference: 'i1' })).join(' ');
    // The echoing error body is never read into the result; the key is not there in any form.
    expect(resultA).not.toContain(KEY_A);
    expect(resultB).not.toContain(KEY_B);
  });

  it('keeps redactors separate: an instance holds only its own secrets', () => {
    const a = new EkompletClient({ apiKey: KEY_A, siteName: 'testsite', baseUrl: BASE, credentialEnv: {} });
    const b = new EkompletClient({ apiKey: KEY_B, siteName: 'testsite', baseUrl: BASE, credentialEnv: {} });
    expect(a.redactor.hasSecret(KEY_A)).toBe(true);
    expect(a.redactor.hasSecret(KEY_B)).toBe(false);
    expect(b.redactor.hasSecret(KEY_B)).toBe(true);
    expect(b.redactor.hasSecret(KEY_A)).toBe(false);
    // B neither knows nor needs A's key: its text is only redacted for its own.
    expect(b.redactor.redact(`a=${KEY_A} b ${KEY_B}`)).toBe(`a=${KEY_A} b ‹redacted›`);
  });

  it('does not accumulate keys of earlier instances', () => {
    for (let index = 0; index < 200; index += 1) {
      createEkompletGateway({ apiKey: `gcq-zz-tenant-qx-${index}`, siteName: 'testsite', baseUrl: BASE });
    }
    const fresh = new EkompletClient({ apiKey: KEY_A, siteName: 'testsite', baseUrl: BASE, credentialEnv: {} });
    expect(fresh.redactor.redact('gcq-zz-tenant-qx-7')).toBe('gcq-zz-tenant-qx-7');
    // 200 gateways with the whole tool table each: slow on a shared CI machine.
  }, 30_000);

  it('redacts audit records with the key of the instance that ran the call', async () => {
    process.env.EKOMPLET_AUDIT_LOG = join(dir, 'audit.jsonl');
    const failing = (key: string) =>
      vi.fn(async () => {
        throw new TypeError(`connection refused while sending ${key}`);
      }) as unknown as typeof fetch;
    const a = createEkompletGateway({ apiKey: KEY_A, siteName: 'testsite', baseUrl: BASE, fetchImpl: failing(KEY_A), maxAttempts: 1 });
    const b = createEkompletGateway({ apiKey: KEY_B, siteName: 'testsite', baseUrl: BASE, fetchImpl: failing(KEY_B), maxAttempts: 1 });
    await a.callTool('get_project', { reference: 'i1' }, { requestId: 'a' });
    await b.callTool('get_project', { reference: 'i1' }, { requestId: 'b' });

    const errors = auditLines(process.env.EKOMPLET_AUDIT_LOG).filter(line => line.action === 'error');
    expect(errors.map(line => line.requestId)).toEqual(['a', 'b']);
    const log = JSON.stringify(errors);
    expect(log).not.toContain(KEY_A);
    expect(log).not.toContain(KEY_B);
  });

  it('redacts with the server client’s key on the MCP path', async () => {
    const tool = EKOMPLET_TOOLS.find(t => t.name === 'ekomplet_get_project')!;
    const original = tool.handler;
    tool.handler = async () => {
      throw new Error('failed with test-api-key');
    };
    try {
      const { mcpClient } = await connect();
      const result = await mcpClient.callTool({ name: 'ekomplet_get_project', arguments: { reference: 'i1' } });
      expect(texts(result).join(' ')).not.toContain('test-api-key');
    } finally {
      tool.handler = original;
    }
  });

  it('lets a dropped instance and its key be garbage collected', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    let gateway: ReturnType<typeof createEkompletGateway> | undefined = createEkompletGateway({
      apiKey: fakeKey('droppablz'),
      siteName: 'testsite', baseUrl: BASE,
    });
    const ref = new WeakRef(gateway);
    gateway = undefined;
    for (let attempt = 0; attempt < 10 && ref.deref(); attempt += 1) {
      await new Promise(resolve => setImmediate(resolve));
      gc();
    }
    expect(ref.deref()).toBeUndefined();
  });
});

/** Sample input per tool, used to check each tool's declared upstream requests. */
interface Sample {
  input: GatewayJsonObject;
  /** Values for path placeholders that are not top-level input fields. */
  vars?: Record<string, string | number>;
  /** Call as a person (the "my" tools). */
  actAs?: boolean;
}
const EMAIL = 'mette.hansen@demobyg.test';
const hourRow = { employeeId: 4, projectId: 1, date: '2026-11-23', hours: 7.5 };
const offerLine = { offerId: 2, lineType: 'item', description: 'Kabel', quantity: 10, salesPrice: 12.5 };
const invoiceLine = { invoiceId: 5, name: 'Montage', quantity: 2, salesPrice: 650 };
const SAMPLES: Record<string, Sample> = {
  get_site_info: { input: {} },
  list_setup: { input: { kind: 'project_groups' } },
  get_user_roles: { input: { userId: '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0' } },
  list_projects: { input: { filter: { field: 'ProjectReference', value: '2314' } } },
  get_project: { input: { projectId: 1 } },
  get_project_notes: { input: { projectId: 1 } },
  get_project_budget: { input: { projectId: 1, includeHistory: true } },
  get_project_economy: { input: { projectId: 1 } },
  get_project_documentation: { input: { projectId: 1 } },
  find_projects_over_budget: { input: { thresholdPercent: 80 } },
  list_deleted: { input: { kind: 'projects' } },
  list_worksheets: { input: { fromDate: '2026-11-01' } },
  get_worksheet: { input: { worksheetId: 3, includeStatuses: true } },
  list_my_worksheets: { input: {}, actAs: true },
  list_calendar_events: { input: { eventId: 6 } },
  list_hours: { input: { fromDate: '2026-11-01', toDate: '2026-11-30' } },
  get_hours: { input: { hourIds: [9] } },
  summarize_hours: { input: { fromDate: '2026-11-01', toDate: '2026-11-30', groupBy: 'employee' } },
  find_missing_hours: { input: { fromDate: '2026-11-23', toDate: '2026-11-29', minimumHours: 37 } },
  list_my_hours: { input: { fromDate: '2026-11-23', toDate: '2026-11-29' }, actAs: true },
  list_employees: { input: { employeeId: 4 } },
  list_customers: { input: { customerNumber: 1001 } },
  list_suppliers: { input: { supplierId: 8 } },
  find_customers: { input: { query: 'Demobyg' } },
  find_suppliers: { input: { query: 'Demogrossisten' } },
  list_contacts: { input: { customerId: 3 } },
  list_addresses: { input: { supplierId: 8 } },
  list_invoices: { input: { filter: { field: 'Status', value: 'Ikke betalt' } } },
  get_invoice: { input: { invoiceId: 5, includeLines: true }, vars: { invoiceIds: 5 } },
  find_overdue_invoices: { input: {} },
  find_offers_to_follow_up: { input: { expiresWithinDays: 14 } },
  list_invoice_lines: { input: { invoiceIds: [5] } },
  list_offers: { input: { includeTotals: true } },
  get_offer: { input: { offerId: 2, includeLines: true } },
  get_offer_pdf: { input: { offerId: 2 } },
  list_offer_lines: { input: { lineId: 11 } },
  list_offer_states: { input: { offerId: 2 } },
  list_offer_texts: { input: { offerId: 2 } },
  list_purchase_invoices: { input: { purchaseInvoiceId: 12 } },
  list_purchase_invoice_lines: { input: { filter: { field: 'ProjectID', operator: 'IsNull' } } },
  list_accounts: { input: { accountId: 13 } },
  list_ledger_entries: { input: { byCollectiveAccount: true, includeYearEnd: true } },
  list_budgets: { input: { budgetId: 14 } },
  list_subscriptions: { input: { subscriptionId: '0b1c2d3e-4f50-4172-8394-a5b6c7d8e9f0' } },
  list_catalogs: { input: {} },
  find_items: { input: { eans: ['5701234567890'] } },
  list_standard_lines: { input: { projectGroupId: 15 } },
  list_project_quality_forms: { input: { projectNumber: 2314 } },
  get_quality_form: { input: { recordId: 16 } },
  get_quality_report_pdf: { input: { projectNumber: '2314' } },
  create_project: { input: { projectType: 'service', customerId: 3, projectName: 'Serviceeftersyn' } },
  update_project: { input: { projectId: 1, note: 'På pause' } },
  update_project_description: { input: { projectId: 1, description: 'Ny tavle' } },
  add_project_items: { input: { projectId: 1, items: [{ description: 'Kabel', quantity: 10 }] } },
  upload_project_document: { input: { projectId: 1, fileName: 'foto.jpg', mimeType: 'image/jpeg', fileBase64: 'AAAA' } },
  add_project_budget: { input: { projectId: 1, cost: { materials: 1000 } } },
  update_project_budget: { input: { projectId: 1, materialCosts: 1200 } },
  create_worksheets: { input: { items: [{ projectId: 1, employeeId: 4 }] } },
  update_worksheets: { input: { items: [{ worksheetId: 3, status: 'in_progress' }] } },
  set_worksheet_statuses: { input: { items: [{ statusValueId: 18, templateId: 19, value: true }] } },
  register_hours: { input: { items: [hourRow] } },
  update_hours: { input: { items: [{ hourId: 9, hours: 6 }] } },
  update_my_hours: { input: { items: [{ hourId: 9, hours: 6 }] }, actAs: true },
  register_my_hours: { input: { items: [{ projectId: 1, date: '2026-11-23', hours: 7.5 }] }, actAs: true },
  create_employee: { input: { employeeNumber: '42', name: 'Ole Montør', startDate: '2026-12-01' } },
  update_employee: { input: { employeeId: 4, employeeNumber: '42', name: 'Ole Montør', startDate: '2026-12-01' } },
  create_customer: { input: { name: 'Demobyg ApS' } },
  create_supplier: { input: { name: 'Demogrossisten A/S' } },
  save_contact: { input: { customerId: 3, name: 'Jens Jensen' } },
  create_project_invoice: { input: { projectNumber: '2314' } },
  update_invoice_texts: { input: { invoiceId: 5, billingNote: 'Aftalt pris' } },
  set_invoice_requisition_number: { input: { invoiceId: 5, requisitionNumber: 'R-1' } },
  add_invoice_lines: { input: { items: [invoiceLine] } },
  update_invoice_lines: { input: { items: [{ lineId: 7, quantity: 3 }] }, vars: { invoiceId: 5 } },
  delete_invoice_lines: { input: { items: [{ lineId: 7 }] }, vars: { invoiceId: 5 } },
  delete_draft_invoices: { input: { items: [{ invoiceId: 5 }] } },
  create_offer: { input: { customerId: 3, title: 'Ny varmepumpe' } },
  update_offer: { input: { offerId: 2, followUpDate: '2026-12-20' } },
  update_offer_texts: { input: { items: [{ offerId: 2, note: 'Ring torsdag' }] } },
  add_offer_lines: { input: { items: [offerLine] } },
  update_offer_lines: { input: { items: [{ lineId: 11, quantity: 12 }] } },
  save_budget: { input: { startDate: '2027-01-01', endDate: '2027-12-31', amount: 100000, accountId: 13 } },
  save_dimension: { input: { kind: 'department', name: 'Aarhus' } },
  create_cost_codes: { input: { kind: 'cost_code', name: 'El' } },
  create_units: { input: { units: [{ name: 'Stykker', shortName: 'STK' }] } },
  change_user_roles: { input: { userId: '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0', add: ['1b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0'] } },
};

/** What the sample upstream answers: enough for every tool to run its whole path. */
function sampleReply(path: string): unknown {
  const tail = path.slice(new URL(BASE).pathname.replace(/\/$/, '').length);
  if (tail === '/api/v4/fitters') return { data: [{ id: 4, email: EMAIL, isPlannable: true }], hasErrors: false };
  if (tail === '/api/v4/fitters/4') return { data: { id: 4, name: 'Ole Montør' }, hasErrors: false };
  if (tail === '/api/v4/invoices/5') return { data: [{ id: 5, isDraft: true }], total: 1 };
  if (tail === '/api/v4/invoicelines/7') return { data: [{ id: 7, invoiceID: 5 }], total: 1 };
  if (tail === '/api/v4/projects/search') return { data: [{ projectID: 1, fitterHours: [] }], total: 1 };
  if (tail === '/api/v4/fitterhours/query') return { data: { data: [{ id: 9, fitterID: 4, projectID: 1, hours: 7.5, date: '2026-11-23T00:00:00' }] } };
  if (tail === '/api/v4/invoicelines/7') return { data: [{ id: 7, invoiceID: 5, itemName: 'Montage', amount: 2, unitPrice: 650 }], total: 1 };
  if (tail === '/api/v4/worksheets/3') return { data: [{ id: 3, startDate: '2026-11-23T00:00:00', statusEnum: 'NotStarted' }], total: 1 };
  if (tail === '/api/v4/offers/lines/11') return { data: [{ id: 11, offerID: 2, unitCount: 10, salesPrice: 12.5 }] };
  if (tail === '/api/v4/projects/budgets/1') return { successObjects: [{ projectBudget: { projectBudgetID: 17, projectBudgetCostResponseDTO: { materials: 1000 } } }] };
  return { data: [], hasErrors: false };
}

describe('tool catalog', () => {
  it('lists every registered tool, matching the gateway definitions', async () => {
    expect(ekompletToolCatalog.map(entry => entry.name)).toEqual(ekompletGatewayTools.map(tool => tool.name));
    for (const entry of ekompletToolCatalog) {
      const { upstream, broad, ...definition } = entry;
      expect(typeof broad).toBe('boolean');
      if (broad) expect(entry.riskLevel).toBe('read');
      expect(definition).toEqual(ekompletGatewayTools.find(tool => tool.name === entry.name));
      expect(upstream.length).toBeGreaterThan(0);
      for (const operation of upstream) {
        // A read is a GET, or a POST to one of E-Komplet's search endpoints (filter in the body).
        expect(operation.access === 'read' ? operation.method === 'GET' || SEARCH_PATHS.has(operation.path) : true).toBe(true);
        if (entry.riskLevel === 'read') {
          expect(operation.access).toBe('read');
        }
      }
    }

    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual(
      ekompletToolCatalog.map(entry => `ekomplet_${entry.name}`).sort(),
    );
    for (const tool of tools) {
      const entry = ekompletToolCatalog.find(e => `ekomplet_${e.name}` === tool.name)!;
      expect(entry.title).toBe(tool.title);
      expect(entry.description).toBe(tool.description);
      expect(Object.keys(entry.inputSchema.properties as object).sort()).toEqual(
        Object.keys(tool.inputSchema.properties ?? {}).sort(),
      );
    }
  });

  it('is deeply frozen', () => {
    expect(Object.isFrozen(ekompletToolCatalog)).toBe(true);
    const visit = (value: unknown) => {
      if (typeof value === 'object' && value !== null) {
        expect(Object.isFrozen(value)).toBe(true);
        Object.values(value).forEach(visit);
      }
    };
    visit(ekompletToolCatalog);
    expect(() => {
      (ekompletToolCatalog[0] as { name: string }).name = 'changed';
    }).toThrow(TypeError);
  });

  it('declares exactly the upstream requests each tool makes', async () => {
    process.env.EKOMPLET_ENABLE_WRITES = 'true';
    for (const entry of ekompletToolCatalog) {
      const sample = SAMPLES[entry.name];
      expect(sample, `sample input for ${entry.name}`).toBeDefined();
      const input = sample!.input;
      const fetchImpl = vi.fn(async (url: string) => Response.json(sampleReply(new URL(url).pathname)));
      const gw = createEkompletGateway({ apiKey: KEY_A, siteName: 'testsite', baseUrl: BASE, fetchImpl: fetchImpl as unknown as typeof fetch });
      const result = await gw.callTool(entry.name, input, sample!.actAs ? { actAs: { email: EMAIL } } : undefined);
      expect(result.isError, `${entry.name}: ${texts(result).join(' ')}`).toBeUndefined();
      if (entry.batch) expect(result.structuredContent, entry.name).toMatchObject({ ok: 1 });
      expect(fetchImpl.mock.calls.length, entry.name).toBeGreaterThan(0);

      const firstRow = Array.isArray(input.items) ? (input.items[0] as Record<string, unknown>) : {};
      const values: Record<string, unknown> = { ...firstRow, ...input, ...sample!.vars };
      const declared = entry.upstream.map(op => ({
        method: op.method,
        path: op.path.replace(/\{(\w+)\}/g, (_, name: string) => encodeURIComponent(String(values[name] ?? ''))),
      }));
      const made = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>).map(([url, init]) => ({
        method: init.method,
        path: new URL(url).pathname.slice(new URL(BASE).pathname.replace(/\/$/, '').length),
      }));
      for (const request of made) {
        expect(declared, `${entry.name} made ${request.method} ${request.path}`).toContainEqual(request);
      }
    }
  }, 30_000);
});
