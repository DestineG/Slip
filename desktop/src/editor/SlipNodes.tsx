import React from 'react';
import { Extension, InputRule, Node, mergeAttributes } from '@tiptap/core';
import { Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { Node as PMNode } from '@tiptap/pm/model';
import {
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type NodeViewProps,
} from '@tiptap/react';
import type { Block, BlockInput } from '../types';

export function makeBlockId(): string {
  const bytes = new Uint8Array(6);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 10);
  return `b_${hex}`;
}

export const SlipDoc = Node.create({
  name: 'doc',
  topNode: true,
  content: 'slipBlock+',
});

export const SlipInlineText = Node.create({
  name: 'text',
  group: 'inline',
});

/**
 * Append (or focus existing empty) indented note block at the end of a top-level
 * slipCheck's consecutive indented children.
 */
export function appendOrFocusIndentedNote(
  editor: NodeViewProps['editor'],
  checkBlockPos: number,
): void {
  const { state, view } = editor;
  const doc = state.doc;
  let idx = -1;
  let curOffset = 0;
  for (let i = 0; i < doc.childCount; i++) {
    const child = doc.child(i);
    if (curOffset === checkBlockPos) {
      idx = i;
      break;
    }
    curOffset += child.nodeSize;
  }
  if (idx < 0) return;

  // Walk past all consecutive indented blocks under this top-level check
  let scanIdx = idx + 1;
  let insertPos = checkBlockPos + doc.child(idx).nodeSize;
  let lastIndentedPos: number | null = null;
  let lastIndentedNode: PMNode | null = null;

  while (scanIdx < doc.childCount) {
    const child = doc.child(scanIdx);
    const isIndented =
      (child.type.name === 'slipText' || child.type.name === 'slipCheck') &&
      Number(child.attrs.indent) === 1;
    if (!isIndented) break;
    lastIndentedPos = insertPos;
    lastIndentedNode = child;
    insertPos += child.nodeSize;
    scanIdx++;
  }

  // If the last indented child is already an empty slipText, just focus it
  if (
    lastIndentedPos !== null &&
    lastIndentedNode &&
    lastIndentedNode.type.name === 'slipText' &&
    lastIndentedNode.textContent.length === 0
  ) {
    const tr = state.tr.setSelection(TextSelection.create(doc, lastIndentedPos + 1));
    view.dispatch(tr.scrollIntoView());
    view.focus();
    return;
  }

  const newNote = state.schema.nodes.slipText.create({
    blockId: makeBlockId(),
    indent: 1,
    highlight: false,
  });
  let tr = state.tr.insert(insertPos, newNote);
  tr = tr.setSelection(TextSelection.create(tr.doc, insertPos + 1));
  view.dispatch(tr.scrollIntoView());
  view.focus();
}

const CheckBlockView: React.FC<NodeViewProps> = ({ node, updateAttributes, editor, getPos }) => {
  const checked = Boolean(node.attrs.checked);
  const indent = Number(node.attrs.indent) === 1 ? 1 : 0;
  const highlight = Boolean(node.attrs.highlight);

  const toggle = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    updateAttributes({ checked: !checked });
    editor.commands.focus();
  };

  const handleAddNote = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const pos = typeof getPos === 'function' ? getPos() : undefined;
    if (typeof pos === 'number') {
      appendOrFocusIndentedNote(editor, pos);
    }
  };

  return (
    <NodeViewWrapper
      as="div"
      className={[
        'slip-block',
        'slip-check',
        indent === 1 ? 'is-indented' : 'is-top-check',
        checked ? 'is-checked' : '',
        highlight ? 'is-remote-flash' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      data-block-id={node.attrs.blockId}
      data-indent={indent}
    >
      <button
        type="button"
        contentEditable={false}
        className={`slip-checkbox ${checked ? 'checked' : ''}`}
        onMouseDown={toggle}
        aria-label={checked ? '取消勾选' : '勾选完成'}
        aria-pressed={checked}
      >
        {checked && (
          <svg viewBox="0 0 12 12" width="10" height="10" fill="none">
            <path
              d="M2.4 6.2L4.9 8.7L9.6 3.5"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
      </button>
      <NodeViewContent as="div" className="slip-check-content" />
      {indent === 0 && (
        <span contentEditable={false} className="slip-add-note-wrap">
          <button
            type="button"
            className="slip-add-note-btn"
            title="添加备注 · 回车后按 Tab"
            onMouseDown={handleAddNote}
          >
            + 备注
          </button>
        </span>
      )}
    </NodeViewWrapper>
  );
};

export const SlipText = Node.create({
  name: 'slipText',
  group: 'slipBlock',
  content: 'text*',
  defining: true,

  addAttributes() {
    return {
      blockId: { default: null },
      indent: { default: 0 },
      highlight: { default: false },
    };
  },

  parseHTML() {
    return [{ tag: 'p' }, { tag: 'div[data-slip-type="text"]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    const indent = Number(node.attrs.indent) === 1 ? 1 : 0;
    const cls = [
      'slip-block',
      'slip-text',
      indent === 1 ? 'is-indented' : '',
      node.attrs.highlight ? 'is-remote-flash' : '',
    ]
      .filter(Boolean)
      .join(' ');
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        class: cls,
        'data-slip-type': 'text',
        'data-block-id': node.attrs.blockId ?? '',
        'data-indent': String(indent),
      }),
      0,
    ];
  },

  addInputRules() {
    return [
      new InputRule({
        find: /^(?:-\s+)?\[\s?\]\s$/,
        handler: ({ state, range }) => {
          const $from = state.doc.resolve(range.from);
          if ($from.parent.type.name !== 'slipText') return;
          const pos = $from.before($from.depth);
          const attrs = {
            blockId: $from.parent.attrs.blockId ?? makeBlockId(),
            indent: $from.parent.attrs.indent ?? 0,
            checked: false,
            highlight: false,
          };
          state.tr
            .delete(range.from, range.to)
            .setNodeMarkup(pos, state.schema.nodes.slipCheck, attrs);
        },
      }),
      new InputRule({
        find: /^(?:-\s+)?\[[xX]\]\s$/,
        handler: ({ state, range }) => {
          const $from = state.doc.resolve(range.from);
          if ($from.parent.type.name !== 'slipText') return;
          const pos = $from.before($from.depth);
          const attrs = {
            blockId: $from.parent.attrs.blockId ?? makeBlockId(),
            indent: $from.parent.attrs.indent ?? 0,
            checked: true,
            highlight: false,
          };
          state.tr
            .delete(range.from, range.to)
            .setNodeMarkup(pos, state.schema.nodes.slipCheck, attrs);
        },
      }),
      new InputRule({
        find: /^#{1,2}\s$/,
        handler: ({ state, range }) => {
          const $from = state.doc.resolve(range.from);
          if ($from.parent.type.name !== 'slipText') return;
          const pos = $from.before($from.depth);
          const attrs = {
            blockId: $from.parent.attrs.blockId ?? makeBlockId(),
            highlight: false,
          };
          state.tr
            .delete(range.from, range.to)
            .setNodeMarkup(pos, state.schema.nodes.slipHeading, attrs);
        },
      }),
      new InputRule({
        find: /^---\s$/,
        handler: ({ state, range }) => {
          const $from = state.doc.resolve(range.from);
          if ($from.parent.type.name !== 'slipText') return;
          const pos = $from.before($from.depth);
          const end = $from.after($from.depth);
          const divider = state.schema.nodes.slipDivider.create({
            blockId: $from.parent.attrs.blockId ?? makeBlockId(),
            highlight: false,
          });
          const nextText = state.schema.nodes.slipText.create({
            blockId: makeBlockId(),
            indent: 0,
            highlight: false,
          });
          state.tr.replaceWith(pos, end, [divider, nextText]);
          state.tr.setSelection(TextSelection.create(state.tr.doc, pos + divider.nodeSize + 1));
        },
      }),
    ];
  },
});

export const SlipHeading = Node.create({
  name: 'slipHeading',
  group: 'slipBlock',
  content: 'text*',
  defining: true,

  addAttributes() {
    return {
      blockId: { default: null },
      highlight: { default: false },
    };
  },

  parseHTML() {
    return [{ tag: 'h1' }, { tag: 'h2' }, { tag: 'h3' }, { tag: 'div[data-slip-type="heading"]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    const cls = [
      'slip-block',
      'slip-heading',
      node.attrs.highlight ? 'is-remote-flash' : '',
    ]
      .filter(Boolean)
      .join(' ');
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        class: cls,
        'data-slip-type': 'heading',
        'data-block-id': node.attrs.blockId ?? '',
      }),
      0,
    ];
  },
});

export const SlipCheck = Node.create({
  name: 'slipCheck',
  group: 'slipBlock',
  content: 'text*',
  defining: true,

  addAttributes() {
    return {
      blockId: { default: null },
      indent: { default: 0 },
      checked: { default: false },
      highlight: { default: false },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-slip-type="check"]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        'data-slip-type': 'check',
        'data-block-id': node.attrs.blockId ?? '',
        'data-indent': String(node.attrs.indent ?? 0),
        'data-checked': String(Boolean(node.attrs.checked)),
      }),
      0,
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(CheckBlockView);
  },
});

export const SlipDivider = Node.create({
  name: 'slipDivider',
  group: 'slipBlock',
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      blockId: { default: null },
      highlight: { default: false },
    };
  },

  parseHTML() {
    return [{ tag: 'hr' }, { tag: 'div[data-slip-type="divider"]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    const cls = [
      'slip-block',
      'slip-divider',
      node.attrs.highlight ? 'is-remote-flash' : '',
    ]
      .filter(Boolean)
      .join(' ');
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        class: cls,
        'data-slip-type': 'divider',
        'data-block-id': node.attrs.blockId ?? '',
        contenteditable: 'false',
      }),
      ['hr'],
    ];
  },
});

const uniqueBlockIdKey = new PluginKey('slipUniqueBlockId');
const slipVisualDecoKey = new PluginKey('slipVisualDeco');

/**
 * Pure helper for Tab indentation so keyboard logic is unit-testable without DOM.
 */
export function applySlipTab(
  state: import('@tiptap/pm/state').EditorState,
  delta: 0 | 1,
): import('@tiptap/pm/state').Transaction | null {
  const { $from } = state.selection;
  if ($from.depth < 1) return null;
  const parent = $from.parent;
  if (parent.type.name !== 'slipText' && parent.type.name !== 'slipCheck') {
    return null;
  }
  const index = $from.index(0);
  const pos = $from.before(1);

  if (delta === 1) {
    // Zero orphan-indent guardrail: cannot indent block 0 or immediately after a divider
    if (index === 0) return null;
    const prevNode = state.doc.child(index - 1);
    if (prevNode.type.name === 'slipDivider') return null;

    // Key Spec D behavior: pressing Tab on an EMPTY top-level slipCheck converts it into
    // an indented slipText note (so Enter -> Tab smoothly starts a task comment!)
    if (
      parent.type.name === 'slipCheck' &&
      Number(parent.attrs.indent) === 0 &&
      parent.textContent.length === 0
    ) {
      return state.tr.setNodeMarkup(pos, state.schema.nodes.slipText, {
        blockId: parent.attrs.blockId ?? makeBlockId(),
        indent: 1,
        highlight: false,
      });
    }
  }

  if (Number(parent.attrs.indent) === delta) return null;
  return state.tr.setNodeMarkup(pos, undefined, {
    ...parent.attrs,
    indent: delta,
  });
}

export const SlipBehavior = Extension.create({
  name: 'slipBehavior',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: uniqueBlockIdKey,
        appendTransaction(_transactions, _oldState, newState) {
          const seen = new Set<string>();
          let tr = newState.tr;
          let modified = false;
          newState.doc.forEach((node, offset) => {
            const cur = node.attrs.blockId as string | null | undefined;
            if (!cur || seen.has(cur)) {
              const fresh = makeBlockId();
              seen.add(fresh);
              tr = tr.setNodeMarkup(offset, undefined, { ...node.attrs, blockId: fresh });
              modified = true;
            } else {
              seen.add(cur);
            }
          });
          if (modified) {
            tr.setMeta('addToHistory', false);
            return tr;
          }
          return null;
        },
      }),
      new Plugin({
        key: slipVisualDecoKey,
        props: {
          decorations(state) {
            const decos: Decoration[] = [];
            const selFrom = state.selection.from;
            const selEmpty = state.selection.empty;
            let parentChecked = false;
            let prevWasIndented = false;

            state.doc.forEach((node, offset) => {
              const isIndented =
                (node.type.name === 'slipText' || node.type.name === 'slipCheck') &&
                Number(node.attrs.indent) === 1;
              const classes: string[] = [];

              if (!isIndented) {
                parentChecked = node.type.name === 'slipCheck' && Boolean(node.attrs.checked);
                if (prevWasIndented) {
                  classes.push('is-after-indent-group');
                }
                prevWasIndented = false;
              } else {
                prevWasIndented = true;
                if (parentChecked) {
                  classes.push('is-parent-checked');
                }
                const inside = selFrom > offset && selFrom < offset + node.nodeSize;
                if (inside) {
                  classes.push('is-focused-indented');
                  if (
                    selEmpty &&
                    node.type.name === 'slipText' &&
                    node.textContent.length === 0
                  ) {
                    classes.push('is-focused-empty-note');
                  }
                }
              }

              if (classes.length > 0) {
                decos.push(Decoration.node(offset, offset + node.nodeSize, { class: classes.join(' ') }));
              }
            });

            return DecorationSet.create(state.doc, decos);
          },
        },
      }),
    ];
  },

  addKeyboardShortcuts() {
    const runTab = (delta: 0 | 1) => {
      const { state, view } = this.editor;
      const tr = applySlipTab(state, delta);
      if (tr) view.dispatch(tr);
      return true; // always swallow Tab inside paper so focus never jumps out
    };

    return {
      Tab: () => runTab(1),
      'Shift-Tab': () => runTab(0),

      'Mod-Enter': () => {
        const { state, view } = this.editor;
        const { $from } = state.selection;
        if ($from.depth < 1) return false;
        const parent = $from.parent;
        const pos = $from.before(1);
        if (parent.type.name === 'slipCheck') {
          const tr = state.tr.setNodeMarkup(pos, undefined, {
            ...parent.attrs,
            checked: !parent.attrs.checked,
          });
          view.dispatch(tr);
          return true;
        }
        if (parent.type.name === 'slipText') {
          const tr = state.tr.setNodeMarkup(pos, state.schema.nodes.slipCheck, {
            blockId: parent.attrs.blockId ?? makeBlockId(),
            indent: parent.attrs.indent ?? 0,
            checked: false,
            highlight: false,
          });
          view.dispatch(tr);
          return true;
        }
        return false;
      },

      'Mod-Shift-c': () => {
        const { state, view } = this.editor;
        const { $from } = state.selection;
        if ($from.depth < 1) return false;
        const parent = $from.parent;
        const pos = $from.before(1);
        if (parent.type.name === 'slipCheck') {
          const tr = state.tr.setNodeMarkup(pos, state.schema.nodes.slipText, {
            blockId: parent.attrs.blockId ?? makeBlockId(),
            indent: parent.attrs.indent ?? 0,
            highlight: false,
          });
          view.dispatch(tr);
          return true;
        }
        if (parent.type.name === 'slipText' || parent.type.name === 'slipHeading') {
          const tr = state.tr.setNodeMarkup(pos, state.schema.nodes.slipCheck, {
            blockId: parent.attrs.blockId ?? makeBlockId(),
            indent: parent.type.name === 'slipText' ? (parent.attrs.indent ?? 0) : 0,
            checked: false,
            highlight: false,
          });
          view.dispatch(tr);
          return true;
        }
        return false;
      },

      Enter: () => {
        const { state, view } = this.editor;
        const { selection } = state;
        const { $from } = selection;
        if ($from.depth < 1) return false;

        const parent = $from.parent;
        const pos = $from.before(1);
        const isEmpty = parent.textContent.length === 0;

        if (parent.type.name === 'slipCheck' && isEmpty && selection.empty) {
          if (Number(parent.attrs.indent) === 1) {
            const tr = state.tr.setNodeMarkup(pos, undefined, { ...parent.attrs, indent: 0 });
            view.dispatch(tr);
            return true;
          }
          const tr = state.tr.setNodeMarkup(pos, state.schema.nodes.slipText, {
            blockId: parent.attrs.blockId ?? makeBlockId(),
            indent: 0,
            highlight: false,
          });
          view.dispatch(tr);
          return true;
        }

        if (
          parent.type.name === 'slipText' &&
          isEmpty &&
          selection.empty &&
          Number(parent.attrs.indent) === 1
        ) {
          const tr = state.tr.setNodeMarkup(pos, undefined, { ...parent.attrs, indent: 0 });
          view.dispatch(tr);
          return true;
        }

        const nextType =
          parent.type.name === 'slipCheck'
            ? state.schema.nodes.slipCheck
            : state.schema.nodes.slipText;
        const nextAttrs =
          nextType === state.schema.nodes.slipCheck
            ? {
                blockId: makeBlockId(),
                indent: Number(parent.attrs.indent) === 1 ? 1 : 0,
                checked: false,
                highlight: false,
              }
            : {
                blockId: makeBlockId(),
                indent: parent.type.name === 'slipText' ? (Number(parent.attrs.indent) === 1 ? 1 : 0) : 0,
                highlight: false,
              };

        let tr = state.tr;
        if (!selection.empty) {
          tr = tr.deleteSelection();
        }
        tr = tr.split(tr.selection.from, 1, [{ type: nextType, attrs: nextAttrs }]);
        view.dispatch(tr.scrollIntoView());
        return true;
      },

      Backspace: () => {
        const { state, view } = this.editor;
        const { selection } = state;
        if (!selection.empty) return false;
        const { $from } = selection;
        if ($from.depth < 1 || $from.parentOffset !== 0) return false;

        const parent = $from.parent;
        const pos = $from.before(1);

        if (
          (parent.type.name === 'slipText' || parent.type.name === 'slipCheck') &&
          Number(parent.attrs.indent) === 1
        ) {
          const tr = state.tr.setNodeMarkup(pos, undefined, { ...parent.attrs, indent: 0 });
          view.dispatch(tr);
          return true;
        }

        if (parent.type.name === 'slipCheck' || parent.type.name === 'slipHeading') {
          const tr = state.tr.setNodeMarkup(pos, state.schema.nodes.slipText, {
            blockId: parent.attrs.blockId ?? makeBlockId(),
            indent: 0,
            highlight: false,
          });
          view.dispatch(tr);
          return true;
        }

        const index = $from.index(0);
        if (index > 0) {
          const prevNode = state.doc.child(index - 1);
          if (prevNode.type.name === 'slipDivider') {
            const tr = state.tr.delete(pos - prevNode.nodeSize, pos);
            view.dispatch(tr);
            return true;
          }
        }

        return false;
      },
    };
  },
});

export interface TipTapBlockJson {
  type: 'slipText' | 'slipHeading' | 'slipCheck' | 'slipDivider';
  attrs: Record<string, unknown>;
  content?: Array<{ type: 'text'; text: string }>;
}

export interface TipTapDocJson {
  type: 'doc';
  content: TipTapBlockJson[];
}

export function blocksToTipTapDoc(
  blocks: Block[],
  highlightIds?: Set<string>,
): TipTapDocJson {
  const list =
    blocks.length > 0
      ? blocks
      : [
          {
            id: makeBlockId(),
            type: 'text' as const,
            indent: 0 as const,
            text: '',
            checked: false,
            updatedAt: new Date().toISOString(),
          },
        ];

  return {
    type: 'doc',
    content: list.map((b) => {
      const highlight = Boolean(highlightIds && highlightIds.has(b.id));
      if (b.type === 'heading') {
        return {
          type: 'slipHeading',
          attrs: { blockId: b.id, highlight },
          ...(b.text ? { content: [{ type: 'text', text: b.text }] } : {}),
        };
      }
      if (b.type === 'check') {
        return {
          type: 'slipCheck',
          attrs: {
            blockId: b.id,
            indent: b.indent === 1 ? 1 : 0,
            checked: Boolean(b.checked),
            highlight,
          },
          ...(b.text ? { content: [{ type: 'text', text: b.text }] } : {}),
        };
      }
      if (b.type === 'divider') {
        return {
          type: 'slipDivider',
          attrs: { blockId: b.id, highlight },
        };
      }
      return {
        type: 'slipText',
        attrs: {
          blockId: b.id,
          indent: b.indent === 1 ? 1 : 0,
          highlight,
        },
        ...(b.text ? { content: [{ type: 'text', text: b.text }] } : {}),
      };
    }),
  };
}

export function tipTapDocToBlockInputs(doc: PMNode): BlockInput[] {
  const out: BlockInput[] = [];
  doc.forEach((node) => {
    const id = (node.attrs.blockId as string | null) ?? makeBlockId();
    if (node.type.name === 'slipHeading') {
      out.push({ id, type: 'heading', indent: 0, text: node.textContent, checked: false });
    } else if (node.type.name === 'slipCheck') {
      out.push({
        id,
        type: 'check',
        indent: Number(node.attrs.indent) === 1 ? 1 : 0,
        text: node.textContent,
        checked: Boolean(node.attrs.checked),
      });
    } else if (node.type.name === 'slipDivider') {
      out.push({ id, type: 'divider', indent: 0, text: '', checked: false });
    } else {
      out.push({
        id,
        type: 'text',
        indent: Number(node.attrs.indent) === 1 ? 1 : 0,
        text: node.textContent,
        checked: false,
      });
    }
  });
  return out;
}

export function blockInputsToBlocks(inputs: BlockInput[], baseMap: Map<string, Block>): Block[] {
  const now = new Date().toISOString();
  return inputs.map((b) => {
    const id = b.id || makeBlockId();
    const prev = baseMap.get(id);
    const indent: 0 | 1 = b.type === 'heading' || b.type === 'divider' ? 0 : b.indent === 1 ? 1 : 0;
    const checked = b.type === 'check' ? Boolean(b.checked) : false;
    const text = b.type === 'divider' ? '' : b.text;
    const unchanged =
      prev &&
      prev.type === b.type &&
      prev.indent === indent &&
      prev.text === text &&
      prev.checked === checked;
    return {
      id,
      type: b.type,
      indent,
      text,
      checked,
      updatedAt: unchanged ? prev.updatedAt : now,
    };
  });
}
