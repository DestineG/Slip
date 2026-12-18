import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createSlipMcpServer } from './server.js';

const tmpDirs: string[] = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slip-mcp-test-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function parseToolResult(res: Awaited<ReturnType<Client['callTool']>>) {
  const content = res.content as Array<{ type: string; text?: string }>;
  return JSON.parse(content[0]?.text ?? '{}');
}

describe('@slip/mcp 8-tool contract', () => {
  it('exposes exactly 8 domain-agnostic tools (no delete/history) and guards CAS/snapshot expiry/last-note', async () => {
    const dataDir = makeTempDir();
    const server = createSlipMcpServer({ dataDir });
    const client = new Client({ name: 'slip-test-client', version: '0.1.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'note_append',
      'note_archive',
      'note_create',
      'note_diff',
      'note_patch',
      'note_read',
      'note_replace',
      'notes_list',
    ]);

    const listed = parseToolResult(await client.callTool({ name: 'notes_list', arguments: {} }));
    expect(listed.map((n: { id: string }) => n.id)).toEqual(['today', 'scratch', 'temp']);

    const appended = parseToolResult(
      await client.callTool({
        name: 'note_append',
        arguments: {
          noteId: 'today',
          expectedRev: 1,
          requestId: 'req-append-1',
          blocks: [
            { id: 'b_task_1', type: 'check', indent: 0, text: '完成实验分析', checked: false },
            { id: 'b_note_1', type: 'text', indent: 1, text: '先跑基准测试', checked: false },
          ],
        },
      }),
    );
    expect(appended.rev).toBe(2);
    expect(appended.blocks[1].parentId).toBe('b_task_1');

    // Patch check + verify diff
    const patched = parseToolResult(
      await client.callTool({
        name: 'note_patch',
        arguments: {
          noteId: 'today',
          expectedRev: 2,
          requestId: 'req-patch-1',
          operations: [{ op: 'set_checked', block_id: 'b_task_1', checked: true }],
        },
      }),
    );
    expect(patched.rev).toBe(3);

    const diff = parseToolResult(
      await client.callTool({
        name: 'note_diff',
        arguments: { noteId: 'today', sinceRev: 2 },
      }),
    );
    expect(diff.checkedChanged).toHaveLength(1);
    expect(diff.checkedChanged[0].after).toBe(true);

    // Expired snapshot returns SNAPSHOT_EXPIRED (distinct from NOT_FOUND)
    const expRes = await client.callTool({
      name: 'note_diff',
      arguments: { noteId: 'today', sinceRev: 99 },
    });
    expect(expRes.isError).toBe(true);
    expect(parseToolResult(expRes).error.code).toBe('SNAPSHOT_EXPIRED');

    // CAS conflict returns CONFLICT
    const conflictRes = await client.callTool({
      name: 'note_patch',
      arguments: {
        noteId: 'today',
        expectedRev: 1,
        operations: [{ op: 'set_title', title: 'Stale' }],
      },
    });
    expect(conflictRes.isError).toBe(true);
    expect(parseToolResult(conflictRes).error.code).toBe('CONFLICT');

    // Archiving down to 1 open note works; archiving the last open note fails with LIMIT_EXCEEDED
    await client.callTool({ name: 'note_archive', arguments: { noteId: 'scratch', archived: true } });
    await client.callTool({ name: 'note_archive', arguments: { noteId: 'temp', archived: true } });
    const lastArch = await client.callTool({
      name: 'note_archive',
      arguments: { noteId: 'today', archived: true },
    });
    expect(lastArch.isError).toBe(true);
    expect(parseToolResult(lastArch).error.code).toBe('LIMIT_EXCEEDED');

    await client.close();
  });
});
