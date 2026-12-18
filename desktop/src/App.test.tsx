// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import App from './App';
import type { Editor } from '@tiptap/core';
import { undoDepth } from '@tiptap/pm/history';
import { appendOrFocusIndentedNote, ephemeralDraft, tipTapDocToBlockInputs } from './editor/SlipNodes';
import type { NoteReadView } from './types';
import { slipApi } from './api';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const tray = vi.hoisted(() => ({ open: () => {}, quit: () => {}, change: () => {} }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (event: string, handler: (event?: { payload: { noteId: string } }) => void) => {
    if (event === 'slip:open-settings') tray.open = handler;
    if (event === 'slip:flush-before-quit') tray.quit = handler;
    if (event === 'slip:fs-changed') tray.change = () => handler({ payload: { noteId: '0' } });
    return () => {};
  },
}));

let root: Root;
const find = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const click = async (selector: string) => act(async () => find(selector).click());
const key = async (key: string) => act(async () => {
  window.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: key === 'k' }));
});

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  HTMLElement.prototype.scrollIntoView = vi.fn();
  // jsdom has no range layout for ProseMirror's scroll-to-selection after undo.
  Range.prototype.getClientRects = vi.fn(() => [] as unknown as DOMRectList);
  Range.prototype.getBoundingClientRect = vi.fn(() => new DOMRect());
  root = createRoot(document.body.appendChild(document.createElement('div')));
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function mount(count = 3, state = 'disabled', archived = false, blocks: NoteReadView['blocks'] = []) {
  const notes = Array.from({ length: count }, (_, i) => ({
    id: String(i), title: '签' + i, color: 'sage', rev: 1, archived: archived && i === count - 1,
  }));
  const prefs = { theme: 'paper', alwaysOnTop: false, bodyFontSize: 'medium' };
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    const results: Record<string, unknown> = {
      get_meta: { activeNoteId: '0' }, list_notes: notes,
      read_note: { ...notes[Number((args as { noteId?: string })?.noteId ?? 0)], blocks }, get_prefs: prefs,
      get_app_info: { version: '1.2.3', dataDir: 'data' },
      get_autostart_status: { state, supported: true },
      set_autostart: { state: 'enabled', supported: true },
    };
    if (cmd === 'patch_prefs') return { ...prefs, ...(args as { patch: object }).patch };
    return results[cmd] as never;
  });
  await act(async () => root.render(<App />));
}

it.each([1, 3, 4])('keeps the archive trigger and chooses a tab for %i notes', async (count) => {
  await mount(count);
  expect(document.querySelectorAll('.slip-washi-tab')).toHaveLength(count);
  await click('.slip-folio-trigger');
  expect(find('.slip-folio-tab.is-active').textContent?.includes('已归档')).toBe(count <= 3);
  if (count <= 3) expect(find('.slip-folio-empty').textContent).toContain('右键底部标签');
  await key('Escape');
  await key('k');
  expect(find('.slip-folio-tab.is-active').textContent).not.toContain('已归档');
});

it('switches overlays and persists all three font sizes', async () => {
  await mount();
  await click('.slip-folio-trigger');
  await click('.slip-settings-trigger');
  expect(find('.slip-folio-pop')).toBeNull();
  for (const [i, size] of ['small', 'medium', 'large'].entries()) {
    await click('.font-options button:nth-child(' + (i + 1) + ')');
    expect(find('.slip-shell').dataset.fontSize).toBe(size);
  }
  expect(find('[role=switch]').getAttribute('aria-checked')).toBe('false');
  await click('.open-dir');
  expect(invoke).toHaveBeenCalledWith('open_data_dir');
  await act(async () => {
    find('.slip-washi-tab').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
  });
  expect(find('.slip-settings-pop')).toBeNull();
  expect(find('.slip-ctx-menu')).toBeTruthy();
  await click('.slip-settings-trigger');
  expect(find('.slip-ctx-menu')).toBeNull();
  await key('Escape');
  expect(find('.slip-settings-pop')).toBeNull();
});

it('repairs a stale startup path and refreshes the switch', async () => {
  await mount(3, 'stale_path');
  await click('.slip-settings-trigger');
  expect(find('.stale button').textContent).toBe('更新路径');
  await click('.stale button');
  expect(invoke).toHaveBeenCalledWith('set_autostart', { enabled: true });
  expect(find('.stale')).toBeNull();
  expect(find('[role=switch]').getAttribute('aria-checked')).toBe('true');
});

it('opens the active tab for three overflowing notes and accepts tray settings', async () => {
  await mount();
  const dock = find('.slip-dock-scroll');
  Object.defineProperty(dock, 'scrollWidth', { value: 320 });
  await act(async () => { dock.dispatchEvent(new Event('scroll')); });
  await click('.slip-folio-trigger');
  expect(find('.slip-folio-tab.is-active').textContent).toContain('当前纸叠');
  await act(async () => tray.open());
  expect(find('.slip-folio-pop')).toBeNull();
  expect(find('.slip-settings-pop footer').textContent).toContain('v1.2.3');
  await act(async () => {
    find('.slip-paper').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
  });
  expect(find('.slip-settings-pop')).toBeNull();
});

function edit(text: string) {
  const { editor } = find('.ProseMirror') as HTMLElement & { editor: Editor };
  act(() => { editor.commands.insertContent(text); });
}

const task = { id: 'task', type: 'check', indent: 0, checked: false, text: '任务', updatedAt: '' } as const;
const note = { ...task, id: 'note', type: 'text', indent: 1, text: '进展' } as const;

async function paper(blocks: NoteReadView['blocks'] = [task]) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await mount(3, 'disabled', false, blocks);
  // Finish TipTap's scheduled initial autofocus before simulating user input.
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  const editor = (find('.ProseMirror') as HTMLElement & { editor: Editor }).editor;
  act(() => { editor.view.focus(); });
  return editor;
}

function addNote() {
  act(() => {
    find('.slip-add-note-btn').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  });
}

function press(key: string) {
  act(() => {
    find('.ProseMirror').dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

it.each(['text', 'check', 'double Enter', 'button', 'Tab'])('undo and redo the entire promoted row: %s', async (action) => {
  const editor = await paper();
  const before = editor.state.doc;
  const inputs = () => tipTapDocToBlockInputs(editor.state.doc, ephemeralDraft.getState(editor.state)?.blockId);
  const original = inputs();
  const save = vi.spyOn(slipApi, 'saveBlocks');
  act(() => { editor.commands.setTextSelection(3); });
  if (action === 'button') addNote();
  else await act(async () => { press('Enter'); });
  if (action === 'check') {
    const checkbox = document.querySelectorAll('.slip-checkbox')[1];
    await act(async () => {
      checkbox.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
  } else if (action === 'double Enter') {
    await act(async () => { press('Enter'); });
  } else {
    if (action === 'Tab') press('Tab');
    edit('新增');
  }
  const promoted = inputs();
  expect(promoted).toHaveLength(2);
  expect(promoted[1]).toMatchObject({
    type: action === 'text' || action === 'check' ? 'check' : 'text',
    checked: action === 'check',
    text: action === 'check' || action === 'double Enter' ? '' : '新增',
  });
  await act(async () => { editor.commands.undo(); });
  expect(inputs()).toEqual(original);
  expect(editor.state.doc.eq(before)).toBe(true);
  expect(undoDepth(editor.state)).toBe(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(save).not.toHaveBeenCalled();
  await act(async () => { editor.commands.redo(); });
  expect(inputs()).toEqual(promoted);
  expect(undoDepth(editor.state)).toBe(1);
  await act(async () => { editor.commands.undo(); });
  expect(inputs()).toEqual(original);
});

it('does not offer or dispatch a child note on an unconfirmed Enter task', async () => {
  const editor = await paper();
  act(() => { editor.commands.setTextSelection(3); });
  await act(async () => { press('Enter'); });
  const row = document.querySelectorAll('.slip-check')[1];
  expect(row.querySelector('.slip-add-note-btn')).toBeNull();
  const before = editor.state;
  expect(appendOrFocusIndentedNote(editor, before.doc.firstChild!.nodeSize)).toBe(false);
  expect(editor.state).toBe(before);
  expect(ephemeralDraft.getState(editor.state)?.source).toBe('enter');
  expect(document.querySelectorAll('.slip-add-note-btn')).toHaveLength(1);
  await act(async () => { edit('现在可以备注'); });
  expect(document.querySelectorAll('.slip-add-note-btn')).toHaveLength(2);
});

it('writes the original payload on undo after autosave and restores the exact row on redo', async () => {
  const editor = await paper();
  const doc = await slipApi.readNote('0');
  const original = tipTapDocToBlockInputs(editor.state.doc);
  const save = vi.spyOn(slipApi, 'saveBlocks').mockImplementation(async (_, rev, blocks) => ({
    ...doc, rev: rev + 1,
    blocks: blocks.map(b => ({ ...b, id: b.id!, indent: b.indent === 1 ? 1 : 0, updatedAt: '' })),
  }));
  act(() => { editor.commands.setTextSelection(3); });
  await act(async () => {
    press('Enter');
    edit('已保存');
    await vi.advanceTimersByTimeAsync(300);
    editor.commands.undo();
    await vi.advanceTimersByTimeAsync(300);
    editor.commands.redo();
    await vi.advanceTimersByTimeAsync(300);
  });
  expect(save).toHaveBeenCalledTimes(3);
  expect(save.mock.calls[1][2]).toEqual(original);
  expect(save.mock.calls[2][2]).toEqual(save.mock.calls[0][2]);
});

it.each(['Escape', 'Backspace', 'Enter', 'blur', 'move'])('removes a button draft on %s without saving', async (action) => {
  const editor = await paper([task, note]);
  const save = vi.spyOn(slipApi, 'saveBlocks');
  const depth = undoDepth(editor.state);
  addNote();
  const draft = ephemeralDraft.getState(editor.state);
  expect(draft?.source).toBe('button');
  addNote();
  expect(ephemeralDraft.getState(editor.state)).toEqual(draft);
  expect(editor.state.doc.childCount).toBe(3);
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(save).not.toHaveBeenCalled();
  expect(document.querySelectorAll('.is-focused-indented')).toHaveLength(2);
  expect(find('.is-focused-empty-note')).toBeTruthy();
  if (action === 'blur') act(() => editor.view.dom.blur());
  else if (action === 'move') act(() => { editor.commands.setTextSelection(1); });
  else press(action);
  expect(editor.state.doc.childCount).toBe(2);
  expect(ephemeralDraft.getState(editor.state)).toBeNull();
  expect(undoDepth(editor.state)).toBe(depth);
  if (action === 'Escape') expect(editor.state.selection.from).toBe(3);
  if (action === 'Backspace' || action === 'Enter') expect(editor.state.selection.from).toBe(7);
  if (action === 'move') expect(editor.state.selection.from).toBe(1);
  await click('.slip-washi-tab:nth-child(2)');
  expect(save).not.toHaveBeenCalled();
});

it.each(['Enter', 'Backspace'])('returns a Tab draft to a normal top-level row on %s', async (key) => {
  const editor = await paper();
  act(() => { editor.commands.setTextSelection(3); });
  await act(async () => {
    press('Enter');
    press('Tab');
  });
  expect(ephemeralDraft.getState(editor.state)?.source).toBe('tab');
  press(key);
  expect(ephemeralDraft.getState(editor.state)).toBeNull();
  expect(editor.state.doc.child(1).attrs.indent).toBe(0);
});

it('does not save an Enter followed by Tab and immediate page switch', async () => {
  const editor = await paper();
  act(() => { editor.commands.setTextSelection(3); });
  const save = vi.spyOn(slipApi, 'saveBlocks');
  press('Enter');
  press('Tab');
  await click('.slip-washi-tab:nth-child(2)');
  expect(save).not.toHaveBeenCalled();
  expect(find('.slip-washi-tab.is-active').textContent).toBe('签1');
});

it('only focuses ordinary empty notes, clearing the entire rail on blur', async () => {
  const editor = await paper([task, note, { ...note, id: 'ordinary', text: '' },
    { ...task, id: 'other' }, { ...note, id: 'other-note' }]);
  addNote();
  expect(ephemeralDraft.getState(editor.state)).toBeNull();
  expect(document.querySelectorAll('.is-focused-indented')).toHaveLength(2);
  expect(find('.is-focused-empty-note')).toBeTruthy();
  act(() => editor.view.dom.blur());
  expect(find('.is-focused-empty-note, .is-focused-indented')).toBeNull();
  expect(editor.state.doc.childCount).toBe(5);
});

it('retains the final Chinese character committed in the DOM after blur', async () => {
  const editor = await paper();
  const doc = await slipApi.readNote('0');
  const save = vi.spyOn(slipApi, 'saveBlocks').mockResolvedValue({ ...doc, rev: 2 });
  addNote();
  const dom = editor.view.dom;
  const id = ephemeralDraft.getState(editor.state)?.blockId;
  await act(async () => {
    dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    dom.blur();
    find('.slip-text.is-indented').textContent = '中';
    dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }));
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(editor.state.doc.childCount).toBe(2);
  expect(editor.state.doc.child(1).textContent).toBe('中');
  expect(ephemeralDraft.getState(editor.state)).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(save.mock.calls[0][2][1]).toMatchObject({ id, text: '中' });
});

it.each(['blur', 'move'])('defers cleanup during IME %s until composition ends', async (action) => {
  const editor = await paper();
  addNote();
  const dom = editor.view.dom;
  act(() => { dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
  if (action === 'blur') act(() => dom.blur());
  else act(() => { editor.commands.setTextSelection(1); });
  expect(editor.state.doc.childCount).toBe(2);
  await act(async () => { dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
  expect(editor.state.doc.childCount).toBe(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(editor.state.doc.childCount).toBe(1);
});

it('does not reclaim a replacement document with the same block id after composition', async () => {
  const editor = await paper();
  addNote();
  const replacement = editor.getJSON();
  const dom = editor.view.dom;
  await act(async () => {
    dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    dom.blur();
    dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    editor.commands.setContent(replacement, false);
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(ephemeralDraft.getState(editor.state)).toBeNull();
  expect(editor.state.doc.childCount).toBe(2);
});

it.each([true, false])('promotes a new Enter row on typing (Tab=%s)', async (tab) => {
  const editor = await paper();
  const doc = await slipApi.readNote('0');
  const save = vi.spyOn(slipApi, 'saveBlocks').mockResolvedValue({ ...doc, rev: 2 });
  act(() => { editor.commands.setTextSelection(3); });
  const depth = undoDepth(editor.state);
  await act(async () => {
    press('Enter');
    if (tab) press('Tab');
    edit('内容');
    await vi.advanceTimersByTimeAsync(300);
  });
  expect(ephemeralDraft.getState(editor.state)).toBeNull();
  expect(undoDepth(editor.state)).toBe(depth + 1);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0][2][1]).toMatchObject({
    text: '内容', type: tab ? 'text' : 'check', indent: tab ? 1 : 0,
  });
});

it.each([true, false])('preserves a saved empty check (checked=%s) on Tab and Escape', async (checked) => {
  const saved = { ...task, id: 'saved', text: '', checked };
  const editor = await paper([task, saved]);
  const doc = await slipApi.readNote('0');
  const save = vi.spyOn(slipApi, 'saveBlocks').mockResolvedValue({ ...doc, rev: 2 });
  act(() => { editor.commands.setTextSelection(5); });
  press('Tab');
  expect(ephemeralDraft.getState(editor.state)).toBeNull();
  press('Escape');
  expect(editor.state.doc.child(1).attrs).toMatchObject({ blockId: saved.id, checked });
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(save.mock.calls[0][2][1]).toMatchObject({ id: saved.id, type: 'check', checked });
});

it.each(['Escape', 'blur'])('cancels slow Enter → Tab → %s without a history step, save or loss of remote undo', async (action) => {
  const editor = await paper();
  const doc = await slipApi.readNote('0');
  const save = vi.spyOn(slipApi, 'saveBlocks');
  vi.spyOn(slipApi, 'readNote').mockResolvedValue({ ...doc, rev: 2, blocks: [{ ...task, text: '外部' }] });
  await act(async () => tray.change());
  act(() => { editor.commands.setTextSelection(3); });
  const depth = undoDepth(editor.state);
  const original = editor.state.doc;
  await act(async () => {
    press('Enter');
    await vi.advanceTimersByTimeAsync(300);
    press('Tab');
    await vi.advanceTimersByTimeAsync(300);
    if (action === 'blur') editor.view.dom.blur();
    else press('Escape');
    await vi.advanceTimersByTimeAsync(300);
  });
  expect(editor.state.doc.eq(original)).toBe(true);
  expect(undoDepth(editor.state)).toBe(depth);
  expect(find('.slip-toast').textContent).toContain('外部已更新');
  expect(save).not.toHaveBeenCalled();
});

it('undo immediately reaches the prior edit after cancelling a keyboard draft', async () => {
  const editor = await paper();
  act(() => { editor.commands.setTextSelection(3); });
  await act(async () => {
    press('Enter');
    edit('第二项');
    press('Enter');
    press('Tab');
    press('Escape');
    editor.commands.undo();
  });
  expect(editor.state.doc.textContent).toBe('任务');
});

it('saves a promoted note and never reclaims it when erased', async () => {
  const editor = await paper();
  addNote();
  edit('已完成');
  expect(ephemeralDraft.getState(editor.state)).toBeNull();
  const doc = await slipApi.readNote('0');
  const save = vi.spyOn(slipApi, 'saveBlocks').mockResolvedValue({ ...doc, rev: 2 });
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(save.mock.calls[0][2][1].text).toBe('已完成');
  act(() => {
    editor.commands.deleteRange({ from: 5, to: 8 });
    editor.view.dom.blur();
  });
  expect(editor.state.doc.childCount).toBe(2);
  expect(editor.state.doc.child(1).textContent).toBe('');
});

it('filters a draft from a pending save and avoids a second write on cleanup', async () => {
  const editor = await paper();
  act(() => { editor.commands.setTextSelection(3); });
  edit('修改');
  addNote();
  const doc = await slipApi.readNote('0');
  let finish!: (saved: NoteReadView) => void;
  const save = vi.spyOn(slipApi, 'saveBlocks').mockImplementationOnce(() =>
    new Promise(resolve => { finish = resolve; }));
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(save.mock.calls[0][2]).toEqual([expect.objectContaining({ id: 'task', text: '任务修改' })]);
  act(() => editor.view.dom.blur());
  await act(async () => finish({ ...doc, rev: 2 }));
  expect(save).toHaveBeenCalledTimes(1);
});

it.each(['quit', 'hide', 'window blur', 'blank paper'])('discards a draft on %s', async (action) => {
  const editor = await paper();
  const save = vi.spyOn(slipApi, 'saveBlocks');
  addNote();
  if (action === 'quit') await act(async () => tray.quit());
  else if (action === 'hide') await click('.is-hide-btn');
  else if (action === 'blank paper') await click('.ProseMirror');
  else act(() => { window.dispatchEvent(new Event('blur')); });
  expect(editor.state.doc.childCount).toBe(1);
  expect(save).not.toHaveBeenCalled();
});

it('keeps drafts out of three-way merges and subsequent saves', async () => {
  const editor = await paper();
  const doc = await slipApi.readNote('0');
  act(() => { editor.commands.setTextSelection(3); });
  edit('本地');
  addNote();
  vi.spyOn(slipApi, 'readNote').mockResolvedValue({ ...doc, rev: 2, blocks: [task, note] });
  const merge = vi.spyOn(slipApi, 'mergeBlocks').mockImplementation(async (_, local) => ({
    mergedBlocks: [...local, note], conflicts: [], remoteChangedIds: [note.id],
  }));
  const save = vi.spyOn(slipApi, 'saveBlocks').mockResolvedValue({ ...doc, rev: 3 });
  await act(async () => tray.change());
  expect(merge.mock.calls[0][1].map(b => b.text)).toEqual(['任务本地']);
  expect(save.mock.calls[0][2].map(b => b.text)).toEqual(['任务本地', '进展']);
  expect(ephemeralDraft.getState(editor.state)).toBeNull();
});

it('keeps external undo available after draft creation and dismissal', async () => {
  await paper();
  const doc = await slipApi.readNote('0');
  vi.spyOn(slipApi, 'readNote').mockResolvedValue({ ...doc, rev: 2, blocks: [task, note] });
  await act(async () => tray.change());
  addNote();
  press('Escape');
  expect(find('.slip-toast').textContent).toContain('外部已更新');
});

it.each(['archive', 'restore', 'switch'])('retains unsaved input on %s failure and retries', async (action) => {
  await mount(3, 'disabled', action === 'restore');
  const save = vi.spyOn(slipApi, 'saveBlocks').mockRejectedValueOnce(new Error('disk full'));
  const archive = vi.spyOn(slipApi, 'archiveNote');
  edit('保留正文');
  if (action === 'archive') {
    await key('k');
    await click('[title="归档"]');
  } else if (action === 'restore') {
    await click('.slip-folio-trigger');
    await click('[title="放回标签栏"]');
  } else {
    await click('.slip-washi-tab:nth-child(2)');
  }
  expect(find('.slip-toast').textContent).toContain('保存失败');
  expect(find('.ProseMirror').textContent).toContain('保留正文');
  expect(find('.slip-washi-tab.is-active').textContent).toBe('签0');
  expect(archive).not.toHaveBeenCalled();
  const doc = await slipApi.readNote('0');
  save.mockResolvedValueOnce({ ...doc, rev: 2 });
  await click('.slip-washi-tab:nth-child(2)');
  expect(save).toHaveBeenCalledTimes(2);
  expect(save.mock.calls[1][2][0].text).toBe('保留正文');
  expect(find('.slip-washi-tab.is-active').textContent).toBe('签1');
});

it('keeps the current page on archive CAS rejection', async () => {
  await mount();
  vi.spyOn(slipApi, 'archiveNote').mockRejectedValueOnce(new Error('CONFLICT'));
  await key('k');
  await click('[title="归档"]');
  expect(find('.slip-toast').textContent).toContain('归档失败');
  expect(find('.slip-washi-tab.is-active').textContent).toBe('签0');
});

it('waits for an in-flight save before switching pages', async () => {
  await mount();
  let reject!: (error: Error) => void;
  const save = vi.spyOn(slipApi, 'saveBlocks').mockImplementationOnce(() =>
    new Promise((_, fail) => { reject = fail; }));
  edit('未落盘');
  await click('.slip-washi-tab:nth-child(2)');
  await click('.slip-washi-tab:nth-child(3)');
  expect(save).toHaveBeenCalledTimes(1);
  await act(async () => reject(new Error('CONFLICT')));
  expect(find('.slip-toast').textContent).toContain('保存冲突');
  expect(find('.ProseMirror').textContent).toContain('未落盘');
  expect(find('.slip-washi-tab.is-active').textContent).toBe('签0');
});

it.each(['readNote', 'setActiveNote'] as const)('stays on the original page if %s fails', async (method) => {
  await mount();
  vi.spyOn(slipApi, method).mockRejectedValueOnce(new Error('disk'));
  await click('.slip-washi-tab:nth-child(2)');
  expect(find('.slip-toast').textContent).toContain('切换便签失败');
  expect(find('.slip-washi-tab.is-active').textContent).toBe('签0');
});

it('saves edits made while a previous revision was being written before switching', async () => {
  await mount();
  const doc = await slipApi.readNote('0');
  let finish!: (saved: NoteReadView) => void;
  const save = vi.spyOn(slipApi, 'saveBlocks')
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce({ ...doc, rev: 3 });
  edit('第一段');
  await click('.slip-washi-tab:nth-child(2)');
  edit('追加');
  await act(async () => finish({ ...doc, rev: 2 }));
  expect(save).toHaveBeenCalledTimes(2);
  expect(save.mock.calls[1][1]).toBe(2);
  expect(save.mock.calls[1][2][0].text).toBe('第一段追加');
  expect(find('.slip-washi-tab.is-active').textContent).toBe('签1');
});

it('blocks an unknown startup value', async () => {
  await mount(3, 'conflict');
  await click('.slip-settings-trigger');
  expect(find('.slip-settings-pop').textContent).toContain('启动项已被占用');
  expect(find('[role=switch]')).toBeNull();
});

it.each(['disabled', 'enabled', 'stale_path'] as const)('keeps %s startup read-only in debug builds', async (state) => {
  await mount();
  vi.spyOn(slipApi, 'getAutostartStatus').mockResolvedValueOnce({
    state, supported: true, currentPath: null, registeredValue: null, isDevBuild: true,
  });
  const change = vi.spyOn(slipApi, 'setAutostart');
  await click('.slip-settings-trigger');
  expect(find('[role=switch]').hasAttribute('disabled')).toBe(true);
  await click('[role=switch]');
  if (state === 'stale_path') {
    expect(find('.stale button').hasAttribute('disabled')).toBe(true);
    await click('.stale button');
  }
  expect(change).not.toHaveBeenCalled();
});
