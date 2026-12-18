import { describe, expect, it } from 'vitest';
import { getSchema } from '@tiptap/core';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import {
  SlipBehavior,
  SlipCheck,
  SlipDivider,
  SlipDoc,
  SlipHeading,
  SlipInlineText,
  SlipText,
  applySlipTab,
  blocksToTipTapDoc,
  tipTapDocToBlockInputs,
} from './SlipNodes';
import type { Block } from '../types';

const extensions = [SlipDoc, SlipInlineText, SlipText, SlipHeading, SlipCheck, SlipDivider, SlipBehavior];

describe('SlipNodes flat 4-block lossless roundtrip & comment indent flow', () => {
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
    state = state.apply(state.tr.insertText('!', 2));
    const out = tipTapDocToBlockInputs(state.doc);
    expect(out).toHaveLength(2);
    expect(out[0].id).toBe('b_dup');
    expect(out[1].id).not.toBe('b_dup');
    expect(out[1].id).toMatch(/^b_[0-9a-f]{10}$/);
  });

  it('converts empty top-level slipCheck to indented slipText note on Tab, and blocks orphan indents', () => {
    const schema = getSchema(extensions);
    const doc = schema.nodeFromJSON({
      type: 'doc',
      content: [
        { type: 'slipCheck', attrs: { blockId: 'b_1', indent: 0, checked: false }, content: [{ type: 'text', text: 'Task' }] },
        { type: 'slipCheck', attrs: { blockId: 'b_2', indent: 0, checked: false } },
        { type: 'slipDivider', attrs: { blockId: 'b_div' } },
        { type: 'slipText', attrs: { blockId: 'b_3', indent: 0 }, content: [{ type: 'text', text: 'After divider' }] },
      ],
    });

    // Block 0: orphan indent blocked
    let state = EditorState.create({ schema, doc, selection: TextSelection.create(doc, 2) });
    expect(applySlipTab(state, 1)).toBeNull();

    // Block 1 (empty top-level check after Task): Tab converts to indented slipText note!
    const posBlock1 = doc.child(0).nodeSize + 1;
    state = EditorState.create({ schema, doc, selection: TextSelection.create(doc, posBlock1) });
    const tr = applySlipTab(state, 1);
    expect(tr).not.toBeNull();
    const afterState = state.apply(tr!);
    const out = tipTapDocToBlockInputs(afterState.doc);
    expect(out[1]).toEqual({ id: 'b_2', type: 'text', indent: 1, text: '', checked: false });

    // Block 3 (immediately after divider): orphan indent blocked
    const posBlock3 = doc.child(0).nodeSize + doc.child(1).nodeSize + doc.child(2).nodeSize + 1;
    state = EditorState.create({ schema, doc, selection: TextSelection.create(doc, posBlock3) });
    expect(applySlipTab(state, 1)).toBeNull();
  });
});
