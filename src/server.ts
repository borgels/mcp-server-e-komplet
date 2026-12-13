import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { EkompletClient, type EkompletClientOptions } from './ekomplet/client.js';
import { registerTools } from './tools/ekomplet.js';
import { PACKAGE_VERSION } from './version.js';

export interface CreateServerOptions {
  client?: EkompletClient;
  clientOptions?: EkompletClientOptions;
}

let defaultClient: EkompletClient | undefined;

/**
 * Process-wide client built from the environment. Sharing it means the
 * outbound concurrency limit applies across all sessions, also when a server
 * instance is created per HTTP request.
 */
export function getDefaultClient(): EkompletClient {
  defaultClient ??= new EkompletClient();
  return defaultClient;
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  const server = new McpServer({
    name: 'ekomplet',
    version: PACKAGE_VERSION,
  });

  const client =
    options.client ?? (options.clientOptions ? new EkompletClient(options.clientOptions) : getDefaultClient());
  registerTools(server, client);

  return server;
}
