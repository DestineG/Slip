import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import History from '@tiptap/extension-history';
import Placeholder from '@tiptap/extension-placeholder';
import {
  SlipBehavior,
  SlipCheck,
  SlipDivider,
  SlipDoc,
  SlipHeading,
  SlipInlineText,
  SlipText,
  blockInputsToBlocks,
  blocksToTipTapDoc,
  tipTapDocToBlockInputs,
} from './editor/SlipNodes';
import { slipApi } from './api';
import type {
  HistoryEntry,
  MergeConflict,
  NoteDocSnapshot,
  NoteReadView,
  NoteSummary,
  Prefs,
} from './types';

const TAB_COLORS = ['amber', 'violet', 'slate', 'sage', 'rose', 'sky', 'ochre'] as const;

const DOT_HEX: Record<string, string> = {
  amber: '#D97706',
  violet: '#7C6EE6',
  slate: '#78716C',
  sage: '#5E9B76',
  rose: '#D16A7D',
  sky: '#4A8EC7',
  ochre: '#B8893D',
};

function formatRelTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 15) return '刚刚';
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export default function App() {
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  const [archivedNotes, setArchivedNotes] = useState<NoteSummary[]>([]);
  const [activeNoteId, setActiveNoteId] = useState<string>('today');
  const [activeDoc, setActiveDoc] = useState<NoteReadView | null>(null);
  const [prefs, setPrefs] = useState<Prefs>({
    theme: 'paper',
    alwaysOnTop: false,
    hotkey: 'Ctrl+Alt+N',
  });
  const [headerHot, setHeaderHot] = useState(true);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  // External update toast & conflict state
  const [remoteUndoRev, setRemoteUndoRev] = useState<number | null>(null);
  const [conflicts, setConflicts] = useState<MergeConflict[]>([]);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  // History & Archive drawer
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<'history' | 'archive'>('history');
  const [historyList, setHistoryList] = useState<HistoryEntry[]>([]);
  const [previewSnap, setPreviewSnap] = useState<NoteDocSnapshot | null>(null);

  // Refs for race-free saving, IME protection, and 3-way merge
  const activeNoteIdRef = useRef<string>('today');
  const baseDocRef = useRef<NoteReadView | null>(null);
  const lastSavedRevRef = useRef<number>(0);
  const suppressUpdateRef = useRef<boolean>(false);
  const isComposingRef = useRef<boolean>(false);
  const pendingExternalSyncRef = useRef<boolean>(false);
  const dirtyRef = useRef<boolean>(false);
  const saveTimerRef = useRef<number | null>(null);
  const shimmerTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const undoTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string, ms = 2600) => {
    setToastMsg(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMsg(null), ms);
  }, []);

  const extensions = useMemo(
    () => [
      SlipDoc,
      SlipInlineText,
      SlipText,
      SlipHeading,
      SlipCheck,
      SlipDivider,
      SlipBehavior,
      History.configure({ depth: 100 }),
      Placeholder.configure({
        placeholder: '写点什么，或输入 [] 建一条勾选…',
        showOnlyWhenEditable: true,
        includeChildren: false,
      }),
    ],
    [],
  );

  const flushSaveRef = useRef<() => Promise<void>>(async () => {});

  const editor = useEditor({
    extensions,
    content: {
      type: 'doc',
      content: [{ type: 'slipText', attrs: { blockId: 'b_init000001', indent: 0 } }],
    },
    autofocus: 'end',
    onUpdate: () => {
      if (suppressUpdateRef.current) return;
      dirtyRef.current = true;
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        void flushSaveRef.current();
      }, 260);
    },
  });

  const refreshNoteLists = useCallback(async () => {
    const all = await slipApi.listNotes(true);
    setNotes(all.filter((n) => !n.archived));
    setArchivedNotes(all.filter((n) => n.archived));
    return all;
  }, []);

  const applyDocToEditor = useCallback(
    (doc: NoteReadView, highlightIds?: Set<string>) => {
      if (!editor) return;
      suppressUpdateRef.current = true;
      const prevSel = editor.state.selection;
      editor.commands.setContent(blocksToTipTapDoc(doc.blocks, highlightIds), false);
      try {
        const maxPos = editor.state.doc.content.size;
        const clampedFrom = Math.min(prevSel.from, Math.max(1, maxPos - 1));
        editor.commands.setTextSelection(clampedFrom);
      } catch {
        // Ignore selection restoration failure if doc shrank drastically
      }
      suppressUpdateRef.current = false;

      if (highlightIds && highlightIds.size > 0) {
        if (shimmerTimerRef.current) window.clearTimeout(shimmerTimerRef.current);
        shimmerTimerRef.current = window.setTimeout(() => {
          if (!editor || editor.isDestroyed) return;
          const { state, view } = editor;
          let tr = state.tr;
          let changed = false;
          state.doc.forEach((node, offset) => {
            if (node.attrs.highlight) {
              tr = tr.setNodeMarkup(offset, undefined, { ...node.attrs, highlight: false });
              changed = true;
            }
          });
          if (changed) {
            tr.setMeta('addToHistory', false);
            suppressUpdateRef.current = true;
            view.dispatch(tr);
            suppressUpdateRef.current = false;
          }
        }, 1550);
      }
    },
    [editor],
  );

  const loadNote = useCallback(
    async (noteId: string) => {
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (dirtyRef.current && baseDocRef.current && baseDocRef.current.id !== noteId) {
        await flushSaveRef.current();
      }
      const doc = await slipApi.readNote(noteId);
      activeNoteIdRef.current = doc.id;
      baseDocRef.current = doc;
      lastSavedRevRef.current = doc.rev;
      dirtyRef.current = false;
      setActiveNoteId(doc.id);
      setActiveDoc(doc);
      setConflicts([]);
      setRemoteUndoRev(null);
      applyDocToEditor(doc);
      await slipApi.setActiveNote(doc.id).catch(() => {});
    },
    [applyDocToEditor],
  );

  const handleExternalChange = useCallback(async () => {
    if (!editor || !baseDocRef.current) return;
    if (isComposingRef.current) {
      pendingExternalSyncRef.current = true;
      return;
    }

    const noteId = activeNoteIdRef.current;
    await refreshNoteLists();
    const remote = await slipApi.readNote(noteId).catch(() => null);
    if (!remote) return;

    // Ignore our own writes
    if (remote.rev <= lastSavedRevRef.current) {
      return;
    }

    const prevRev = baseDocRef.current.rev;
    if (!dirtyRef.current) {
      // Clean local editor: compute changed block IDs for gentle 1.5s amber shimmer
      const prevMap = new Map(baseDocRef.current.blocks.map((b) => [b.id, b]));
      const changedIds = new Set<string>();
      for (const b of remote.blocks) {
        const old = prevMap.get(b.id);
        if (
          !old ||
          old.text !== b.text ||
          old.checked !== b.checked ||
          old.indent !== b.indent ||
          old.type !== b.type
        ) {
          changedIds.add(b.id);
        }
      }
      baseDocRef.current = remote;
      lastSavedRevRef.current = remote.rev;
      setActiveDoc(remote);
      applyDocToEditor(remote, changedIds);

      if (changedIds.size > 0) {
        setRemoteUndoRev(prevRev);
        if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current);
        undoTimerRef.current = window.setTimeout(() => setRemoteUndoRev(null), 6000);
      }
      return;
    }

    // Local has unsaved edits -> Rust slip-core 3-way merge!
    const baseBlocks = baseDocRef.current.blocks;
    const baseMap = new Map(baseBlocks.map((b) => [b.id, b]));
    const localInputs = tipTapDocToBlockInputs(editor.state.doc);
    const localBlocks = blockInputsToBlocks(localInputs, baseMap);

    const merge = await slipApi.mergeBlocks(baseBlocks, localBlocks, remote.blocks);
    baseDocRef.current = remote;
    lastSavedRevRef.current = remote.rev;
    setActiveDoc({ ...remote, blocks: merge.mergedBlocks });

    const hi = new Set(merge.remoteChangedIds);
    applyDocToEditor({ ...remote, blocks: merge.mergedBlocks }, hi);

    if (merge.conflicts.length > 0) {
      setConflicts(merge.conflicts);
    } else if (merge.remoteChangedIds.length > 0) {
      setRemoteUndoRev(prevRev);
      if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = window.setTimeout(() => setRemoteUndoRev(null), 6000);
    }

    // Persist merged result on top of remote.rev cleanly
    dirtyRef.current = true;
    void flushSaveRef.current();
  }, [applyDocToEditor, editor, refreshNoteLists]);

  flushSaveRef.current = async () => {
    if (!editor || !baseDocRef.current || !dirtyRef.current) return;
    if (isComposingRef.current) return;

    const noteId = baseDocRef.current.id;
    const expectedRev = baseDocRef.current.rev;
    const inputs = tipTapDocToBlockInputs(editor.state.doc);
    dirtyRef.current = false;

    try {
      const saved = await slipApi.saveBlocks(noteId, expectedRev, inputs);
      baseDocRef.current = saved;
      lastSavedRevRef.current = saved.rev;
      setActiveDoc(saved);
      void refreshNoteLists();
    } catch (err) {
      const msg = String(err);
      if (msg.includes('CONFLICT')) {
        dirtyRef.current = true;
        await handleExternalChange();
      } else {
        dirtyRef.current = true;
        showToast('保存遇到问题，请重试');
      }
    }
  };

  // Boot once editor is ready
  useEffect(() => {
    if (!editor) return;
    let cancelled = false;
    (async () => {
      const [loadedPrefs, meta] = await Promise.all([
        slipApi.getPrefs().catch(() => prefs),
        slipApi.getMeta(),
      ]);
      if (cancelled) return;
      setPrefs(loadedPrefs);
      const all = await refreshNoteLists();
      const open = all.filter((n) => !n.archived);
      const initialId = open.some((n) => n.id === meta.activeNoteId)
        ? meta.activeNoteId
        : (open[0]?.id ?? 'today');
      await loadNote(initialId);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);

  // Apply theme attribute on <html>
  useEffect(() => {
    document.documentElement.dataset.theme = prefs.theme;
  }, [prefs.theme]);

  // Chinese IME composition guard on editor DOM
  useEffect(() => {
    if (!editor) return;
    const dom = editor.view.dom;
    const onStart = () => {
      isComposingRef.current = true;
    };
    const onEnd = () => {
      isComposingRef.current = false;
      if (pendingExternalSyncRef.current) {
        pendingExternalSyncRef.current = false;
        void handleExternalChange();
      } else if (dirtyRef.current) {
        if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = window.setTimeout(() => {
          void flushSaveRef.current();
        }, 260);
      }
    };
    dom.addEventListener('compositionstart', onStart);
    dom.addEventListener('compositionend', onEnd);
    return () => {
      dom.removeEventListener('compositionstart', onStart);
      dom.removeEventListener('compositionend', onEnd);
    };
  }, [editor, handleExternalChange]);

  const handleTogglePin = useCallback(async () => {
    const next: Prefs = { ...prefs, alwaysOnTop: !prefs.alwaysOnTop };
    const saved = await slipApi.savePrefs(next);
    setPrefs(saved);
    showToast(saved.alwaysOnTop ? '已置顶' : '已取消置顶', 1500);
  }, [prefs, showToast]);

  const handleToggleTheme = useCallback(async () => {
    const next: Prefs = {
      ...prefs,
      theme: prefs.theme === 'paper' ? 'charcoal' : 'paper',
    };
    const saved = await slipApi.savePrefs(next);
    setPrefs(saved);
  }, [prefs]);

  const handleCreateNote = useCallback(async () => {
    if (notes.length >= 7) {
      showToast('最多同时保留 7 张便签，可先归档旧便签');
      return;
    }
    const used = new Set(notes.map((n) => n.color));
    const color = TAB_COLORS.find((c) => !used.has(c)) ?? TAB_COLORS[notes.length % TAB_COLORS.length];
    try {
      const created = await slipApi.createNote(`便签 ${notes.length + 1}`, color);
      await refreshNoteLists();
      await loadNote(created.id);
      setRenamingId(created.id);
      setRenameDraft(created.title);
    } catch {
      showToast('已达到 7 张便签上限');
    }
  }, [loadNote, notes, refreshNoteLists, showToast]);

  // Listen for Tauri FS watcher & tray events
  useEffect(() => {
    const unlisteners: Array<() => void> = [];
    void slipApi.onFsChanged(() => {
      void handleExternalChange();
    }).then((u) => unlisteners.push(u));
    void slipApi.onTrayNewNote(() => {
      void handleCreateNote();
    }).then((u) => unlisteners.push(u));
    void slipApi.onTrayTogglePin(() => {
      void handleTogglePin();
    }).then((u) => unlisteners.push(u));
    return () => {
      for (const u of unlisteners) u();
    };
  }, [handleCreateNote, handleExternalChange, handleTogglePin]);

  // Keyboard shortcuts: Ctrl+1..7 tabs, Ctrl+Shift+P pin, Esc close drawer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key >= '1' && e.key <= '7') {
        const idx = Number(e.key) - 1;
        if (notes[idx]) {
          e.preventDefault();
          void loadNote(notes[idx].id);
        }
      } else if (e.ctrlKey && e.shiftKey && (e.key === 'P' || e.key === 'p')) {
        e.preventDefault();
        void handleTogglePin();
      } else if (e.key === 'Escape' && drawerOpen) {
        e.preventDefault();
        setDrawerOpen(false);
        setPreviewSnap(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drawerOpen, handleTogglePin, loadNote, notes]);

  // Save rename
  const commitRename = async () => {
    const targetId = renamingId;
    const nextTitle = renameDraft.trim();
    setRenamingId(null);
    if (!targetId || !nextTitle) return;
    const doc = await slipApi.readNote(targetId);
    if (doc.title === nextTitle) return;
    const saved = await slipApi.saveBlocks(
      targetId,
      doc.rev,
      doc.blocks.map((b) => ({
        id: b.id,
        type: b.type,
        indent: b.indent,
        text: b.text,
        checked: b.checked,
      })),
      nextTitle,
    );
    if (targetId === activeNoteIdRef.current) {
      baseDocRef.current = saved;
      lastSavedRevRef.current = saved.rev;
      setActiveDoc(saved);
    }
    await refreshNoteLists();
  };

  // Undo last external change
  const handleUndoRemote = async () => {
    if (remoteUndoRev === null || !baseDocRef.current) return;
    const restored = await slipApi.restoreHistory(
      baseDocRef.current.id,
      remoteUndoRev,
      baseDocRef.current.rev,
    );
    baseDocRef.current = restored;
    lastSavedRevRef.current = restored.rev;
    setActiveDoc(restored);
    setRemoteUndoRev(null);
    applyDocToEditor(restored);
    await refreshNoteLists();
    showToast('已撤回外部改动', 1800);
  };

  // Resolve a same-block conflict
  const resolveConflict = async (conflict: MergeConflict, choice: 'local' | 'remote') => {
    if (!editor || !baseDocRef.current) return;
    if (choice === 'remote') {
      const inputs = tipTapDocToBlockInputs(editor.state.doc);
      let nextInputs = inputs;
      if (conflict.remote) {
        const exists = inputs.some((b) => b.id === conflict.blockId);
        if (exists) {
          nextInputs = inputs.map((b) =>
            b.id === conflict.blockId
              ? {
                  id: conflict.remote!.id,
                  type: conflict.remote!.type,
                  indent: conflict.remote!.indent,
                  text: conflict.remote!.text,
                  checked: conflict.remote!.checked,
                }
              : b,
          );
        } else {
          nextInputs = [
            ...inputs,
            {
              id: conflict.remote.id,
              type: conflict.remote.type,
              indent: conflict.remote.indent,
              text: conflict.remote.text,
              checked: conflict.remote.checked,
            },
          ];
        }
      } else {
        nextInputs = inputs.filter((b) => b.id !== conflict.blockId);
      }
      const saved = await slipApi.saveBlocks(
        baseDocRef.current.id,
        baseDocRef.current.rev,
        nextInputs,
      );
      baseDocRef.current = saved;
      lastSavedRevRef.current = saved.rev;
      setActiveDoc(saved);
      applyDocToEditor(saved, new Set([conflict.blockId]));
    }
    setConflicts((prev) => prev.filter((c) => c.blockId !== conflict.blockId));
  };

  // History / Archive drawer controls
  const openDrawer = async () => {
    setDrawerOpen(true);
    setPreviewSnap(null);
    const [hist] = await Promise.all([
      slipApi.listHistory(activeNoteIdRef.current),
      refreshNoteLists(),
    ]);
    setHistoryList(hist);
  };

  const handleRestoreRev = async (targetRev: number) => {
    if (!baseDocRef.current) return;
    const restored = await slipApi.restoreHistory(
      baseDocRef.current.id,
      targetRev,
      baseDocRef.current.rev,
    );
    baseDocRef.current = restored;
    lastSavedRevRef.current = restored.rev;
    setActiveDoc(restored);
    applyDocToEditor(restored);
    setDrawerOpen(false);
    setPreviewSnap(null);
    await refreshNoteLists();
    showToast(`已恢复到 v${targetRev}`, 1800);
  };

  const handleArchiveCurrent = async () => {
    if (!baseDocRef.current || notes.length <= 1) {
      showToast('至少保留一张便签');
      return;
    }
    const id = baseDocRef.current.id;
    await slipApi.archiveNote(id, baseDocRef.current.rev, true);
    const all = await refreshNoteLists();
    const nextOpen = all.find((n) => !n.archived && n.id !== id);
    if (nextOpen) {
      await loadNote(nextOpen.id);
    }
    setDrawerOpen(false);
    showToast('已归档便签', 1800);
  };

  const handleUnarchive = async (note: NoteSummary) => {
    if (notes.length >= 7) {
      showToast('标签栏已满 7 张，请先归档一张');
      return;
    }
    await slipApi.archiveNote(note.id, note.rev, false);
    await refreshNoteLists();
    await loadNote(note.id);
    setDrawerOpen(false);
    showToast(`已放回「${note.title}」`, 1800);
  };

  const handleHeaderMouseDown = (e: React.MouseEvent<HTMLElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('button') || target.closest('input')) return;
    if (e.buttons === 1) {
      void slipApi.startDragging();
    }
  };

  return (
    <div
      className="slip-shell"
      onMouseEnter={() => setHeaderHot(true)}
      onMouseLeave={() => {
        if (!drawerOpen && !renamingId) setHeaderHot(false);
      }}
    >
      {/* Ultra-thin 34px floating tab header */}
      <header
        className={`slip-header ${headerHot || drawerOpen || renamingId ? 'is-hot' : 'is-calm'}`}
        onMouseDown={handleHeaderMouseDown}
      >
        <div className="slip-tabs" role="tablist">
          {notes.map((n, idx) => {
            const isActive = n.id === activeNoteId;
            const dotColor = DOT_HEX[n.color] ?? DOT_HEX.amber;
            if (renamingId === n.id) {
              return (
                <input
                  key={n.id}
                  className="slip-tab-rename"
                  value={renameDraft}
                  autoFocus
                  maxLength={14}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onBlur={() => void commitRename()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void commitRename();
                    if (e.key === 'Escape') setRenamingId(null);
                  }}
                />
              );
            }
            return (
              <button
                key={n.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                title={`${n.title} (Ctrl+${idx + 1} · 双击重命名)`}
                className={`slip-tab ${isActive ? 'is-active' : ''}`}
                onClick={() => void loadNote(n.id)}
                onDoubleClick={() => {
                  setRenamingId(n.id);
                  setRenameDraft(n.title);
                }}
              >
                <span
                  className={`slip-dot ${isActive ? 'is-solid' : ''}`}
                  style={{ '--dot-color': dotColor } as React.CSSProperties}
                />
                <span className="slip-tab-label">{n.title}</span>
              </button>
            );
          })}
          {notes.length < 7 && (
            <button
              type="button"
              className="slip-icon-btn slip-add-btn"
              title="新建便签 (最多 7 张)"
              onClick={() => void handleCreateNote()}
            >
              <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
                <path
                  d="M8 3.2V12.8M3.2 8H12.8"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          )}
        </div>

        <div className="slip-actions">
          <button
            type="button"
            className={`slip-icon-btn ${prefs.alwaysOnTop ? 'is-accent' : ''}`}
            title={prefs.alwaysOnTop ? '取消置顶 (Ctrl+Shift+P)' : '置顶窗口 (Ctrl+Shift+P)'}
            onClick={() => void handleTogglePin()}
          >
            <svg viewBox="0 0 16 16" width="13" height="13" fill="none">
              <path
                d="M9.8 2.4L13.6 6.2L12.2 7.6L11.2 7.2L8.4 10L8.8 11.4L7.5 12.7L5.1 10.3L2.5 13.5L5.7 10.9L3.3 8.5L4.6 7.2L6 7.6L8.8 4.8L8.4 3.8L9.8 2.4Z"
                stroke="currentColor"
                strokeWidth="1.25"
                strokeLinejoin="round"
                fill={prefs.alwaysOnTop ? 'currentColor' : 'none'}
              />
            </svg>
          </button>

          <button
            type="button"
            className="slip-icon-btn"
            title={prefs.theme === 'paper' ? '切换到柔墨暗色' : '切换到暖纸亮色'}
            onClick={() => void handleToggleTheme()}
          >
            {prefs.theme === 'paper' ? (
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none">
                <path
                  d="M12.8 9.6A5.2 5.2 0 0 1 6.4 3.2A5.3 5.3 0 1 0 12.8 9.6Z"
                  stroke="currentColor"
                  strokeWidth="1.3"
                  strokeLinejoin="round"
                />
              </svg>
            ) : (
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none">
                <circle cx="8" cy="8" r="2.8" stroke="currentColor" strokeWidth="1.3" />
                <path
                  d="M8 2V3.2M8 12.8V14M2 8H3.2M12.8 8H14M3.7 3.7L4.6 4.6M11.4 11.4L12.3 12.3M12.3 3.7L11.4 4.6M4.6 11.4L3.7 12.3"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                />
              </svg>
            )}
          </button>

          <button
            type="button"
            className={`slip-icon-btn ${drawerOpen ? 'is-accent' : ''}`}
            title="历史版本与归档"
            onClick={() => (drawerOpen ? setDrawerOpen(false) : void openDrawer())}
          >
            <svg viewBox="0 0 16 16" width="13" height="13" fill="none">
              <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.3" />
              <path
                d="M8 4.9V8.2L10.3 9.6"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>

          <button
            type="button"
            className="slip-icon-btn"
            title="隐藏到托盘 (Ctrl+Alt+N 唤起)"
            onClick={() => void slipApi.hideWindow()}
          >
            <svg viewBox="0 0 16 16" width="13" height="13" fill="none">
              <path d="M3.5 8.5H12.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      </header>

      {/* Main quiet writing paper */}
      <main
        className="slip-paper"
        onClick={(e) => {
          if (e.target === e.currentTarget && editor) {
            editor.commands.focus('end');
          }
        }}
      >
        <EditorContent editor={editor} className="slip-editor-host" />
      </main>

      {/* Non-destructive same-block conflict compare bar */}
      {conflicts.length > 0 && (
        <div className="slip-conflict-bar">
          <div className="slip-conflict-head">
            <span>有 {conflicts.length} 行同时被外部修改（已优先保留你的编辑）</span>
          </div>
          <div className="slip-conflict-diff">
            <div className="slip-conflict-line">
              <em>外部：</em>
              <span>{conflicts[0].remote?.text || '（已删除）'}</span>
            </div>
          </div>
          <div className="slip-conflict-actions">
            <button
              type="button"
              className="slip-pill-btn"
              onClick={() => void resolveConflict(conflicts[0], 'local')}
            >
              保留我的
            </button>
            <button
              type="button"
              className="slip-pill-btn is-primary"
              onClick={() => void resolveConflict(conflicts[0], 'remote')}
            >
              采用外部
            </button>
          </div>
        </div>
      )}

      {/* Subtle floating feedback pill (external edit undo / toast) */}
      {(remoteUndoRev !== null || toastMsg) && conflicts.length === 0 && (
        <div className="slip-toast">
          {remoteUndoRev !== null ? (
            <>
              <span>外部已更新</span>
              <button
                type="button"
                className="slip-toast-action"
                onClick={() => void handleUndoRemote()}
              >
                撤销
              </button>
            </>
          ) : (
            <span>{toastMsg}</span>
          )}
        </div>
      )}

      {/* Read-only History & Archive Drawer */}
      {drawerOpen && (
        <div
          className="slip-drawer-backdrop"
          onClick={() => {
            setDrawerOpen(false);
            setPreviewSnap(null);
          }}
        >
          <aside className="slip-drawer" onClick={(e) => e.stopPropagation()}>
            <div className="slip-drawer-head">
              <div className="slip-drawer-tabs">
                <button
                  type="button"
                  className={drawerTab === 'history' ? 'is-active' : ''}
                  onClick={() => {
                    setDrawerTab('history');
                    setPreviewSnap(null);
                  }}
                >
                  历史版本
                </button>
                <button
                  type="button"
                  className={drawerTab === 'archive' ? 'is-active' : ''}
                  onClick={() => {
                    setDrawerTab('archive');
                    setPreviewSnap(null);
                  }}
                >
                  已归档 ({archivedNotes.length})
                </button>
              </div>
              <button
                type="button"
                className="slip-icon-btn"
                onClick={() => {
                  setDrawerOpen(false);
                  setPreviewSnap(null);
                }}
                aria-label="关闭"
              >
                ×
              </button>
            </div>

            {drawerTab === 'history' && (
              <div className="slip-drawer-body">
                {previewSnap ? (
                  <div className="slip-snap-preview">
                    <div className="slip-snap-bar">
                      <button
                        type="button"
                        className="slip-link-btn"
                        onClick={() => setPreviewSnap(null)}
                      >
                        ← 返回列表
                      </button>
                      <button
                        type="button"
                        className="slip-pill-btn is-primary"
                        onClick={() => void handleRestoreRev(previewSnap.rev)}
                      >
                        恢复到 v{previewSnap.rev}
                      </button>
                    </div>
                    <div className="slip-snap-meta">
                      v{previewSnap.rev} · {formatRelTime(previewSnap.updatedAt)}
                    </div>
                    <div className="slip-snap-blocks">
                      {previewSnap.blocks.map((b) => (
                        <div
                          key={b.id}
                          className={`slip-snap-row type-${b.type} ${b.indent ? 'is-indented' : ''} ${b.checked ? 'is-checked' : ''}`}
                        >
                          {b.type === 'check' && <span>{b.checked ? '☑' : '☐'} </span>}
                          {b.type === 'divider' ? <hr /> : <span>{b.text || '\u00A0'}</span>}
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="slip-drawer-list">
                    <div className="slip-drawer-note-title">
                      当前：{activeDoc?.title}（v{activeDoc?.rev}）
                    </div>
                    {historyList.map((h) => (
                      <div key={h.rev} className="slip-drawer-item">
                        <button
                          type="button"
                          className="slip-drawer-item-main"
                          onClick={async () => {
                            const snap = await slipApi.readHistorySnapshot(activeNoteId, h.rev);
                            setPreviewSnap(snap);
                          }}
                        >
                          <div className="slip-drawer-item-top">
                            <strong>v{h.rev}</strong>
                            <span>{formatRelTime(h.updatedAt)}</span>
                          </div>
                          <div className="slip-drawer-item-sub">
                            {h.preview || `（空白 · ${h.blockCount} 块）`}
                          </div>
                        </button>
                        {h.rev !== activeDoc?.rev && (
                          <button
                            type="button"
                            className="slip-mini-btn"
                            onClick={() => void handleRestoreRev(h.rev)}
                          >
                            恢复
                          </button>
                        )}
                      </div>
                    ))}
                    {historyList.length === 0 && (
                      <div className="slip-drawer-empty">暂无历史快照</div>
                    )}
                  </div>
                )}
              </div>
            )}

            {drawerTab === 'archive' && (
              <div className="slip-drawer-body">
                <div className="slip-drawer-list">
                  {notes.length > 1 && activeDoc && (
                    <button
                      type="button"
                      className="slip-archive-current-btn"
                      onClick={() => void handleArchiveCurrent()}
                    >
                      归档当前便签「{activeDoc.title}」
                    </button>
                  )}
                  {archivedNotes.map((n) => (
                    <div key={n.id} className="slip-drawer-item">
                      <div className="slip-drawer-item-main">
                        <div className="slip-drawer-item-top">
                          <strong>{n.title}</strong>
                          <span>{formatRelTime(n.updatedAt)}</span>
                        </div>
                        <div className="slip-drawer-item-sub">
                          {n.preview || `（${n.blockCount} 块）`}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="slip-mini-btn"
                        onClick={() => void handleUnarchive(n)}
                      >
                        放回
                      </button>
                    </div>
                  ))}
                  {archivedNotes.length === 0 && (
                    <div className="slip-drawer-empty">还没有已归档的便签</div>
                  )}
                </div>
              </div>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
