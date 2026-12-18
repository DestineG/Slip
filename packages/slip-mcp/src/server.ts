import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { runSlipCli, SlipCliError, type SlipCliOptions } from './cli.js';

const blockTypeSchema = z.enum(['text', 'heading', 'check', 'divider']);

const blockInputSchema = z.object({
  id: z.string().optional(),
  type: blockTypeSchema,
  indent: z.number().int().min(0).max(1).optional().default(0),
  text: z.string().optional().default(''),
  checked: z.boolean().optional().default(false),
});

const patchOpSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('set_title'), title: z.string().min(1) }),
  z.object({ op: z.literal('set_color'), color: z.string().min(1) }),
  z.object({
    op: z.literal('insert_block'),
    after_block_id: z.string().nullable().optional().default(null),
    block: blockInputSchema,
  }),
  z.object({
    op: z.literal('replace_block'),
    block_id: z.string().min(1),
    block: blockInputSchema,
  }),
  z.object({
    op: z.literal('set_checked'),
    block_id: z.string().min(1),
    checked: z.boolean(),
  }),
  z.object({
    op: z.literal('remove_block'),
    block_id: z.string().min(1),
  }),
  z.object({
    op: z.literal('move_block'),
    block_id: z.string().min(1),
    after_block_id: z.string().nullable().optional().default(null),
  }),
]);

function okJson(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errJson(err: unknown) {
  const payload =
    err instanceof SlipCliError
      ? { error: { code: err.code, message: err.message } }
      : { error: { code: 'INTERNAL_ERROR', message: String(err) } };
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
  };
}

export function createSlipMcpServer(opts?: SlipCliOptions): McpServer {
  const server = new McpServer({
    name: 'slip-mcp',
    version: '0.1.0',
  });

  server.registerTool(
    'notes_list',
    {
      description: 'List sticky notes in Slip (open tabs by default, or include archived notes).',
      inputSchema: {
        includeArchived: z.boolean().optional().default(false),
      },
    },
    async ({ includeArchived }) => {
      try {
        const args = includeArchived ? ['list', '--archived'] : ['list'];
        return okJson(await runSlipCli(args, undefined, opts));
      } catch (err) {
        return errJson(err);
      }
    },
  );

  server.registerTool(
    'note_read',
    {
      description:
        'Read a sticky note by ID, returning rev, casToken, structured flat blocks (with inferred parentId for indented blocks), and rendered markdown.',
      inputSchema: {
        noteId: z.string().min(1),
      },
    },
    async ({ noteId }) => {
      try {
        return okJson(await runSlipCli(['read', noteId], undefined, opts));
      } catch (err) {
        return errJson(err);
      }
    },
  );

  server.registerTool(
    'note_diff',
    {
      description:
        'Compute block-level semantic diff (added, removed, updated, checkedChanged) of a note since a prior revision.',
      inputSchema: {
        noteId: z.string().min(1),
        sinceRev: z.number().int().min(1),
      },
    },
    async ({ noteId, sinceRev }) => {
      try {
        return okJson(
          await runSlipCli(['diff', noteId, '--since-rev', String(sinceRev)], undefined, opts),
        );
      } catch (err) {
        return errJson(err);
      }
    },
  );

  server.registerTool(
    'note_create',
    {
      description: 'Create a new open sticky note tab (enforces the 7 open notes cap).',
      inputSchema: {
        title: z.string().min(1),
        color: z.string().optional(),
        blocks: z.array(blockInputSchema).optional().default([]),
        requestId: z.string().optional(),
      },
    },
    async (input) => {
      try {
        return okJson(await runSlipCli(['create'], input, opts));
      } catch (err) {
        return errJson(err);
      }
    },
  );

  server.registerTool(
    'note_patch',
    {
      description:
        'Apply atomic CAS-guarded block operations (insert/replace/remove/move/set_checked/set_title/set_color) to a note.',
      inputSchema: {
        noteId: z.string().min(1),
        expectedRev: z.number().int().min(1).optional(),
        expectedToken: z.string().optional(),
        operations: z.array(patchOpSchema).min(1),
        requestId: z.string().optional(),
      },
    },
    async (input) => {
      try {
        return okJson(await runSlipCli(['patch'], input, opts));
      } catch (err) {
        return errJson(err);
      }
    },
  );

  server.registerTool(
    'note_append',
    {
      description: 'Append one or more blocks to the end of a sticky note with CAS & idempotency support.',
      inputSchema: {
        noteId: z.string().min(1),
        expectedRev: z.number().int().min(1).optional(),
        expectedToken: z.string().optional(),
        blocks: z.array(blockInputSchema).min(1),
        requestId: z.string().optional(),
      },
    },
    async (input) => {
      try {
        return okJson(await runSlipCli(['append'], input, opts));
      } catch (err) {
        return errJson(err);
      }
    },
  );

  server.registerTool(
    'note_replace',
    {
      description:
        'Replace all blocks of a sticky note (archives a snapshot of the previous content by default).',
      inputSchema: {
        noteId: z.string().min(1),
        expectedRev: z.number().int().min(1).optional(),
        expectedToken: z.string().optional(),
        blocks: z.array(blockInputSchema),
        archivePrevious: z.boolean().optional().default(true),
        requestId: z.string().optional(),
      },
    },
    async (input) => {
      try {
        return okJson(await runSlipCli(['replace'], input, opts));
      } catch (err) {
        return errJson(err);
      }
    },
  );

  server.registerTool(
    'note_archive',
    {
      description: 'Archive or unarchive a sticky note tab (never permanently deletes data).',
      inputSchema: {
        noteId: z.string().min(1),
        expectedRev: z.number().int().min(1).optional(),
        expectedToken: z.string().optional(),
        archived: z.boolean(),
        requestId: z.string().optional(),
      },
    },
    async (input) => {
      try {
        return okJson(await runSlipCli(['archive'], input, opts));
      } catch (err) {
        return errJson(err);
      }
    },
  );

  server.registerTool(
    'note_history',
    {
      description: 'List rolling historical revision snapshots for a sticky note.',
      inputSchema: {
        noteId: z.string().min(1),
      },
    },
    async ({ noteId }) => {
      try {
        return okJson(await runSlipCli(['history', noteId], undefined, opts));
      } catch (err) {
        return errJson(err);
      }
    },
  );

  server.registerTool(
    'note_restore',
    {
      description:
        'Restore a sticky note to a previous revision snapshot (advances rev monotonically).',
      inputSchema: {
        noteId: z.string().min(1),
        targetRev: z.number().int().min(1),
        expectedRev: z.number().int().min(1).optional(),
        requestId: z.string().optional(),
      },
    },
    async (input) => {
      try {
        return okJson(await runSlipCli(['restore'], input, opts));
      } catch (err) {
        return errJson(err);
      }
    },
  );

  return server;
}
