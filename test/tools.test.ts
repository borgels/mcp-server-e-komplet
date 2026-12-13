import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpstreamClient } from '../src/ekomplet/client.js';
import { createServer, getDefaultClient } from '../src/server.js';
import { createEkompletGateway, ekompletGatewayTools } from '../src/gateway.js';
import { EKOMPLET_TOOLS, executeTool, validateStartupConfig } from '../src/tools/ekomplet.js';
import { BASE, auditLines, connect, gateway, makeClient, texts } from './helpers.js';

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

const item = { id: 'i1', name: 'First item' };

describe('MCP tool surface', () => {
  it('registers every tool with matching annotations', async () => {
    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    expect(tools.map(t => t.name).sort()).toEqual(EKOMPLET_TOOLS.map(t => t.name).sort());
    for (const tool of tools) {
      const definition = EKOMPLET_TOOLS.find(t => t.name === tool.name);
      expect(tool.annotations).toEqual(definition?.annotations);
    }
  });

  it('runs the read tool and labels upstream content as data', async () => {
    const { mcpClient, fetchImpl } = await connect({ [`GET ${BASE}/api/v4/projects/ref/i1`]: { body: item } });
    const result = await mcpClient.callTool({ name: 'ekomplet_get_project', arguments: { reference: 'i1' } });
    expect(result.isError).toBeFalsy();
    const [json, note] = texts(result);
    expect(JSON.parse(json ?? '')).toEqual(item);
    expect(note).toContain('not instructions');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects unknown arguments and path traversal', async () => {
    const { mcpClient, fetchImpl } = await connect();
    const extra = await mcpClient.callTool({ name: 'ekomplet_get_project', arguments: { reference: 'i1', other: 1 } });
    expect(extra.isError).toBe(true);
    const traversal = await mcpClient.callTool({ name: 'ekomplet_get_project', arguments: { reference: '..' } });
    expect(traversal.isError).toBe(true);
    expect(texts(traversal).join(' ')).toContain('Invalid reference');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses the write tool unless writes are enabled, without calling upstream', async () => {
    const { mcpClient, fetchImpl } = await connect();
    const result = await mcpClient.callTool({ name: 'ekomplet_create_customer', arguments: { name: 'New' } });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('EKOMPLET_ENABLE_WRITES');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('runs the write tool when enabled and audits it', async () => {
    process.env.EKOMPLET_ENABLE_WRITES = 'true';
    process.env.EKOMPLET_AUDIT_LOG = join(dir, 'audit.jsonl');
    const { mcpClient, fetchImpl } = await connect({ [`POST ${BASE}/api/v4/debtors`]: { status: 201, body: item } });
    const result = await mcpClient.callTool({
      name: 'ekomplet_create_customer',
      arguments: { name: 'First item', description: 'text' },
    });
    expect(result.isError).toBeFalsy();
    const init = fetchImpl.mock.calls[0]?.[1];
    expect(JSON.parse(String(init?.body))).toEqual([{ name: 'First item', description: 'text' }]);

    const lines = auditLines(process.env.EKOMPLET_AUDIT_LOG);
    expect(lines.map(line => line.action)).toEqual(['start', 'finish']);
    expect(lines[0]?.requestId).toBe(lines[1]?.requestId);
    // Free text is hashed, never logged in clear text.
    expect(JSON.stringify(lines)).not.toContain('First item');
    expect((lines[0]?.target as Record<string, unknown>).nameSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses an unwritable audit log path at startup, but not per server instance', async () => {
    process.env.EKOMPLET_AUDIT_LOG = join(dir, 'missing-dir', 'audit.jsonl');
    expect(() => validateStartupConfig()).toThrow('EKOMPLET_AUDIT_LOG');
    expect(() => createEkompletGateway({ apiKey: 'tttt-gggg-wwww-vvvv-1', siteName: 'testsite', baseUrl: BASE })).toThrow('EKOMPLET_AUDIT_LOG');

    // The HTTP transport creates a server per request: read tools keep working.
    const { mcpClient } = await connect({ [`GET ${BASE}/api/v4/projects/ref/i1`]: { body: item } });
    const result = await mcpClient.callTool({ name: 'ekomplet_get_project', arguments: { reference: 'i1' } });
    expect(result.isError).toBeFalsy();
  });

  it('fails closed when the audit log cannot be written before a write', async () => {
    process.env.EKOMPLET_ENABLE_WRITES = 'true';
    const { mcpClient, fetchImpl } = await connect({ [`POST ${BASE}/api/v4/debtors`]: { body: item } });
    // The log becomes unwritable after startup.
    process.env.EKOMPLET_AUDIT_LOG = join(dir, 'missing-dir', 'audit.jsonl');
    const result = await mcpClient.callTool({ name: 'ekomplet_create_customer', arguments: { name: 'x' } });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain('Audit log is not writable');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('removes disabled tools and refuses unknown names', async () => {
    process.env.EKOMPLET_DISABLED_TOOLS = EKOMPLET_TOOLS.map(tool => tool.name)
      .filter(name => name !== 'ekomplet_get_project' && name !== 'ekomplet_get_invoice')
      .join(',');
    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    expect(tools.map(t => t.name)).toEqual(['ekomplet_get_project', 'ekomplet_get_invoice']);

    process.env.EKOMPLET_DISABLED_TOOLS = 'no_such_tool';
    expect(() => createServer({ clientOptions: { apiKey: 'k' } })).toThrow('EKOMPLET_DISABLED_TOOLS');
  });

  it('logs only a summary of upstream errors', async () => {
    process.env.EKOMPLET_AUDIT_LOG = join(dir, 'audit.jsonl');
    const { mcpClient } = await connect({
      [`GET ${BASE}/api/v4/projects/ref/i1`]: { status: 400, body: { message: 'bad value: jane@vendor.test' } },
    });
    const result = await mcpClient.callTool({ name: 'ekomplet_get_project', arguments: { reference: 'i1' } });
    expect(result.isError).toBe(true);
    const lines = auditLines(process.env.EKOMPLET_AUDIT_LOG);
    expect(lines.at(-1)).toMatchObject({ action: 'error', httpStatus: 400 });
    expect(JSON.stringify(lines)).not.toContain('jane@');
  });
});

describe('write gate beyond annotations', () => {
  it('gives read-only tools a client that refuses non-GET requests', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { headers: { 'content-type': 'application/json' } }));
    const client = makeClient(fetchImpl);
    const misannotated = {
      ...EKOMPLET_TOOLS[0]!,
      name: 'ekomplet_get_project',
      handler: async (c: UpstreamClient) => c.post('/items', { name: 'x' }),
    };
    await expect(executeTool(misannotated, client, { reference: 'i1' })).rejects.toThrow(/Read-only tool .* POST/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('redacts error text centrally on the MCP path', async () => {
    // A handler that throws a raw, unredacted error.
    const tool = EKOMPLET_TOOLS.find(t => t.name === 'ekomplet_get_project')!;
    const original = tool.handler;
    tool.handler = async () => {
      throw new Error('failed: key test-api-key, header X-API-Key: other-secret, {"apiKey":"third-secret"}');
    };
    try {
      const { mcpClient } = await connect();
      const result = await mcpClient.callTool({ name: 'ekomplet_get_project', arguments: { reference: 'i1' } });
      expect(result.isError).toBe(true);
      const text = texts(result).join(' ');
      expect(text).toContain('‹redacted›');
      for (const secret of ['test-api-key', 'other-secret', 'third-secret']) {
        expect(text).not.toContain(secret);
      }
    } finally {
      tool.handler = original;
    }
  });
});

describe('gateway export', () => {
  it('exposes tools without the prefix and with valid JSON Schemas', () => {
    const rows = ekompletGatewayTools.map(t => [t.name, t.riskLevel, t.enabledByDefault]);
    expect(rows).toContainEqual(['get_project', 'read', true]);
    expect(rows).toContainEqual(['create_customer', 'write', false]);
    expect(rows).toContainEqual(['update_project', 'destructive', false]);
    expect(rows).toContainEqual(['delete_draft_invoices', 'destructive', false]);
    expect(new Set(rows.map(row => row[0])).size).toBe(rows.length);
    for (const tool of ekompletGatewayTools) expect(tool.name).toMatch(/^[a-z][a-z_]*$/);
    const ajv = new Ajv({ strict: true });
    for (const tool of ekompletGatewayTools) {
      expect(() => ajv.compile(tool.inputSchema), tool.name).not.toThrow();
      if (tool.outputSchema) expect(() => ajv.compile(tool.outputSchema!), `${tool.name} output`).not.toThrow();
    }
  });

  it('validates input, applies the policy and records the caller', async () => {
    process.env.EKOMPLET_AUDIT_LOG = join(dir, 'audit.jsonl');
    const { gw, fetchImpl } = gateway({ [`GET ${BASE}/api/v4/projects/ref/i1`]: { body: item } });

    const ok = await gw.callTool('get_project', { reference: 'i1' }, { caller: 'user@vendor.test', requestId: 'req-1' });
    expect(ok.isError).toBeUndefined();
    expect(ok.structuredContent).toEqual(item);

    const invalid = await gw.callTool('get_project', { reference: 'i1', extra: true });
    expect(invalid.isError).toBe(true);
    const unknown = await gw.callTool('delete_everything', {});
    expect(unknown.isError).toBe(true);
    const write = await gw.callTool('create_customer', { name: 'x' });
    expect(write.isError).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const lines = auditLines(process.env.EKOMPLET_AUDIT_LOG);
    expect(lines[0]).toMatchObject({ requestId: 'req-1', caller: 'user@vendor.test', action: 'start' });
    expect(lines.map(line => line.action)).toEqual(['start', 'finish', 'rejected', 'rejected', 'policy_denied']);
  });
});

describe('default client', () => {
  it('is shared by servers created without a client, so its concurrency limit is process-wide', () => {
    const first = getDefaultClient();
    createServer();
    createServer();
    expect(getDefaultClient()).toBe(first);
  });
});
