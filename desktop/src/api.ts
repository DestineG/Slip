import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type {
  Block,
  BlockInput,
  MergeResult,
  MetaDoc,
  NoteReadView,
  NoteSummary,
  Prefs,
} from './types';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export const slipApi = {
  getMeta(): Promise<MetaDoc> {
    return invoke<MetaDoc>('get_meta');
  },
  setActiveNote(noteId: string): Promise<MetaDoc> {
    return invoke<MetaDoc>('set_active_note', { noteId });
  },
  reorderNotes(noteOrder: string[]): Promise<MetaDoc> {
    return invoke<MetaDoc>('reorder_notes', { noteOrder });
  },
  deleteNote(noteId: string, expectedRev: number): Promise<MetaDoc> {
    return invoke<MetaDoc>('delete_note', { noteId, expectedRev });
  },
  listNotes(includeArchived = false): Promise<NoteSummary[]> {
    return invoke<NoteSummary[]>('list_notes', { includeArchived });
  },
  readNote(noteId: string): Promise<NoteReadView> {
    return invoke<NoteReadView>('read_note', { noteId });
  },
  createNote(title: string, color?: string): Promise<NoteReadView> {
    return invoke<NoteReadView>('create_note', { title, color: color ?? null });
  },
  saveBlocks(
    noteId: string,
    expectedRev: number,
    blocks: BlockInput[],
    title?: string,
    color?: string,
  ): Promise<NoteReadView> {
    return invoke<NoteReadView>('save_blocks', {
      noteId,
      expectedRev,
      blocks,
      title: title ?? null,
      color: color ?? null,
    });
  },
  archiveNote(noteId: string, expectedRev: number | null, archived: boolean): Promise<NoteReadView> {
    return invoke<NoteReadView>('archive_note', {
      noteId,
      expectedRev,
      archived,
    });
  },
  mergeBlocks(base: Block[], local: Block[], remote: Block[]): Promise<MergeResult> {
    return invoke<MergeResult>('merge_blocks', { base, local, remote });
  },
  getPrefs(): Promise<Prefs> {
    return invoke<Prefs>('get_prefs');
  },
  savePrefs(prefs: Prefs): Promise<Prefs> {
    return invoke<Prefs>('save_prefs', { prefs });
  },
  hideWindow(): Promise<void> {
    return invoke<void>('hide_window');
  },
  startDragging(): Promise<void> {
    if (!isTauriRuntime()) return Promise.resolve();
    return getCurrentWindow().startDragging();
  },
  onFsChanged(handler: (payload: { noteId: string | null }) => void): Promise<UnlistenFn> {
    return listen<{ noteId: string | null }>('slip:fs-changed', (ev) => handler(ev.payload));
  },
  onTrayNewNote(handler: () => void): Promise<UnlistenFn> {
    return listen('slip:tray-new-note', () => handler());
  },
  onTrayTogglePin(handler: () => void): Promise<UnlistenFn> {
    return listen('slip:tray-toggle-pin', () => handler());
  },
  onFlushBeforeQuit(handler: () => void): Promise<UnlistenFn> {
    return listen('slip:flush-before-quit', () => handler());
  },
};
