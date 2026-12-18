#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createSlipMcpServer } from './server.js';

async function main() {
  const server = createSlipMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[slip-mcp] fatal:', err);
  process.exit(1);
});
