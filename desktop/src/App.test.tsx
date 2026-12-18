// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import App from './App';
import type { Editor } from '@tiptap/core';
import type { NoteReadView } from './types';
import { slipApi } from './api';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const tray = vi.hoisted(() => ({ open: () => {} }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (event: string, handler: () => void) => {
    if (event === 'slip:open-settings') tray.open = handler;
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
  root = createRoot(document.body.appendChild(document.createElement('div')));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function mount(count = 3, state = 'disabled', archived = false) {
  const notes = Array.from({ length: count }, (_, i) => ({
    id: String(i), title: '签' + i, color: 'sage', rev: 1, archived: archived && i === count - 1,
  }));
  const prefs = { theme: 'paper', alwaysOnTop: false, bodyFontSize: 'medium' };
  vi.mocked(invoke).mockImplementation(async (cmd, args) => {
    const results: Record<string, unknown> = {
      get_meta: { activeNoteId: '0' }, list_notes: notes,
      read_note: { ...notes[Number((args as { noteId?: string })?.noteId ?? 0)], blocks: [] }, get_prefs: prefs,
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
