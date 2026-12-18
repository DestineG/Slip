import { describe, expect, it } from 'vitest';
import { getSchema } from '@tiptap/core';
import { EditorState } from '@tiptap/pm/state';
import {
  SlipBehavior,
  SlipCheck,
  SlipDivider,
  SlipDoc,
  SlipHeading,
  SlipInlineText,
  SlipText,
  blocksToTipTapDoc,
  tipTapDocToBlockInputs,
} from './SlipNodes';
import type { Block } from '../types';

const extensions = [SlipDoc, SlipInlineText, SlipText, SlipHeading, SlipCheck, SlipDivider, SlipBehavior];

describe('SlipNodes flat 4-block lossless roundtrip', () => {
  it('preserves blockId, type, indent, checked, and text across all 4 block types', () => {
    const initial: Block[] = [
      { id: 'b_h1', type: 'heading', indent: 0, text: '今天重点', checked: false, updatedAt: '2026-12-18T00:00:00Z' },
      { id: 'b_c1', type: 'check', indent: 0, text: '完成内核 profiling', checked: false, updatedAt: '2026-12-18T00:00:00Z' },
      { id: 'b_t1', type: 'text', indent: 1, text: '先看 warp stall 分布', checked: false, updatedAt: '2026-12-18T00:00:00Z' },
      { id: 'b_c2', type: 'check', indent: 1, text: '记录 V1 吞吐', checked: true, updatedAt: '2026-12-18T00:00:00Z' },
      { id: 'b_d1', type: 'divider', indent: 0, text: '', checked: false, updatedAt: '2026-12-18T00:00:00Z' },
      { id: 'b_t2', type: 'text', indent: 0, text: '随手记一句话', checked: false, updatedAt: '2026-12-18T00:00:00Z' },
    ];

    const schema = getSchema(extensions);
    const doc = schema.nodeFromJSON(blocksToTipTapDoc(initial));
    const state = EditorState.create({ schema, doc });
    const out = tipTapDocToBlockInputs(state.doc);

    expect(out).toEqual([
      { id: 'b_h1', type: 'heading', indent: 0, text: '今天重点', checked: false },
      { id: 'b_c1', type: 'check', indent: 0, text: '完成内核 profiling', checked: false },
      { id: 'b_t1', type: 'text', indent: 1, text: '先看 warp stall 分布', checked: false },
      { id: 'b_c2', type: 'check', indent: 1, text: '记录 V1 吞吐', checked: true },
      { id: 'b_d1', type: 'divider', indent: 0, text: '', checked: false },
      { id: 'b_t2', type: 'text', indent: 0, text: '随手记一句话', checked: false },
    ]);
  });

  it('assigns unique blockId when blocks are duplicated or missing id', () => {
    const schema = getSchema(extensions);
    const plugins = SlipBehavior.config.addProseMirrorPlugins!.call({
      name: 'slipBehavior',
      options: {},
      storage: {},
      editor: {} as never,
      type: null,
      parent: undefined,
    });
    const doc = schema.nodeFromJSON({
      type: 'doc',
      content: [
        { type: 'slipText', attrs: { blockId: 'b_dup', indent: 0 }, content: [{ type: 'text', text: 'A' }] },
        { type: 'slipText', attrs: { blockId: 'b_dup', indent: 0 }, content: [{ type: 'text', text: 'B' }] },
      ],
    });
    let state = EditorState.create({ schema, doc, plugins });
    // Apply any transaction so appendTransaction deduplicates block IDs
    state = state.apply(state.tr.insertText('!', 2));
    const out = tipTapDocToBlockInputs(state.doc);
    expect(out).toHaveLength(2);
    expect(out[0].id).toBe('b_dup');
    expect(out[1].id).not.toBe('b_dup');
    expect(out[1].id).toMatch(/^b_[0-9a-f]{10}$/);
  });
});
