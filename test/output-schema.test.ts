// Answers in a fixed form (outputSchema): a tool that declares one maps the vendor's response into it, lists it on the
// MCP server and in the gateway catalog, and returns its data as structuredContent in that form. An answer that does
// not fit is never refused: it goes on as text only.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ekompletGatewayTools, ekompletToolCatalog } from '../src/gateway.js';
import { EKOMPLET_TOOLS, mcpToolResult, OUTPUT_NOT_IN_FORM_NOTE } from '../src/tools/ekomplet.js';
import { BASE, connect, gateway, texts } from './helpers.js';

const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('EKOMPLET_')) delete process.env[name];
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
});

const PROJECT = {
  projectID: 2314,
  reference: '2314',
  projectName: 'Tavleskift, Demovej 4',
  customerID: 77,
  isClosed: false,
  isWorkInProgress: true,
  coverageInPercent: 31.5,
  projectBudget: {
    projectBudgetCostResponseDTO: { fitterHoursTotal: 40, total: 52000, materials: 18000, salaryTotal: 30000 },
    projectBudgetSalesResponseDTO: { total: 76000 },
  },
  projectExpectedValues: { hoursExpected: 44, totalTurnOverExp: 78000, totalPurchases: 19000, totalLaborExp: 33000 },
  fitterHours: [
    { hourSpent: 30, isBilled: true },
    { hourSpent: 12.5, isBilled: false },
  ],
  invoiceIDs: [1, 2],
  purchaseOrderIDs: [5],
  worksheetIDs: [8, 9, 10],
  internalNote: 'not part of the form',
};
const IN_FORM = {
  projectId: '2314',
  reference: '2314',
  name: 'Tavleskift, Demovej 4',
  customerId: '77',
  isClosed: false,
  isWorkInProgress: true,
  coveragePercent: 31.5,
  hours: { budget: 40, expected: 44, registered: 42.5, registeredNotBilled: 12.5, overBudget: 2.5 },
  budget: { costTotal: 52000, materialsCost: 18000, salaryCost: 30000, salesTotal: 76000 },
  expected: { turnover: 78000, purchases: 19000, labour: 33000 },
  invoiceCount: 2,
  purchaseInvoiceCount: 1,
  worksheetCount: 3,
};
const ROUTES = { [`POST ${BASE}/api/v4/projects/search`]: { body: { data: [PROJECT], total: 1, hasErrors: false } } };

describe('the form', () => {
  it('is declared as an object schema on the tools that have one, without format or $schema', () => {
    const economy = ekompletGatewayTools.find(t => t.name === 'get_project_economy')!;
    expect(economy.outputSchema?.type).toBe('object');
    expect(economy.outputSchema?.additionalProperties).toBe(false);
    expect(JSON.stringify(economy.outputSchema)).not.toMatch(/"format"|\$schema/);
    expect(ekompletGatewayTools.find(t => t.name === 'get_project')).not.toHaveProperty('outputSchema');
    expect(ekompletToolCatalog.find(t => t.name === 'get_project_economy')?.outputSchema).toEqual(economy.outputSchema);
  });

  it('has an object root on every tool that declares one', () => {
    for (const tool of ekompletGatewayTools.filter(t => t.outputSchema)) expect(tool.outputSchema?.type, tool.name).toBe('object');
  });
});

describe('the gateway', () => {
  it('returns the data in the form as structuredContent and as text', async () => {
    const { gw, fetchImpl } = gateway(ROUTES);
    const result = await gw.callTool('get_project_economy', { projectId: 2314 });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual(IN_FORM);
    expect(JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body))).toMatchObject({ id: 2314, includeFitterHours: true });
    const tool = EKOMPLET_TOOLS.find(t => t.name === 'ekomplet_get_project_economy')!;
    expect(tool.outputSchema!.safeParse(result.structuredContent).success).toBe(true);
    expect(texts(result)[0]).toContain(JSON.stringify(IN_FORM));
  });

  it('keeps the form for a field the vendor did not give: null, never left out', async () => {
    const { gw } = gateway({ [`POST ${BASE}/api/v4/projects/search`]: { body: { data: [{ projectID: 9 }] } } });
    const result = await gw.callTool('get_project_economy', { projectId: 9 });
    expect(result.structuredContent).toMatchObject({
      projectId: '9',
      reference: null,
      coveragePercent: null,
      hours: { budget: null, expected: null, registered: 0, registeredNotBilled: 0, overBudget: null },
      invoiceCount: 0,
    });
  });

  it('says so when the project is not on the site', async () => {
    const { gw } = gateway({ [`POST ${BASE}/api/v4/projects/search`]: { body: { data: [] } } });
    const result = await gw.callTool('get_project_economy', { projectId: 9 });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('No project with that id');
  });
});

describe('the MCP server', () => {
  it('lists the form and returns structuredContent the SDK client checks against it', async () => {
    const { mcpClient } = await connect(ROUTES);
    const { tools } = await mcpClient.listTools();
    expect(tools.find(t => t.name === 'ekomplet_get_project_economy')?.outputSchema?.type).toBe('object');
    expect(tools.find(t => t.name === 'ekomplet_get_project')?.outputSchema).toBeUndefined();
    const result = await mcpClient.callTool({ name: 'ekomplet_get_project_economy', arguments: { projectId: 2314 } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(IN_FORM);
    expect(texts(result)[0]).toBe(JSON.stringify(IN_FORM));
  });

  it('passes an answer that does not fit on as text only, never refused', () => {
    const tool = EKOMPLET_TOOLS.find(t => t.name === 'ekomplet_get_project_economy')!;
    const wrong = { ...IN_FORM, invoiceCount: 'two' };
    const result = mcpToolResult(tool, wrong);
    expect(result).not.toHaveProperty('structuredContent');
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toBe(OUTPUT_NOT_IN_FORM_NOTE);
    expect(texts(result)[1]).toBe(JSON.stringify(wrong));
  });

  it('leaves a tool without a form as it was: text only', () => {
    const tool = EKOMPLET_TOOLS.find(t => t.name === 'ekomplet_get_project')!;
    expect(mcpToolResult(tool, { id: 'i1' })).not.toHaveProperty('structuredContent');
  });
});
