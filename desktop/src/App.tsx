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
  makeBlockId,
  tipTapDocToBlockInputs,
} from './editor/SlipNodes';
import { slipApi } from './api';
import type {
  Block,
  MergeConflict,
  NoteReadView,
  NoteSummary,
  Prefs,
} from './types';

const TAB_COLORS = ['amber', 'violet', 'slate', 'sage', 'rose', 'sky', 'ochre'] as const;

type PendingDeleteAction =
  | {
      kind: 'delete';
      note: NoteSummary;
      expectedRev: number;
      wasActive: boolean;
      wasArchived: boolean;
    }
  | {
      kind: 'clear';
      noteId: string;
      title: string;
      prevBlocks: Block[];
      expectedRev: number;
    }
  | {
      kind: 'archive';
      note: NoteSummary;
      expectedRev: number;
    };

interface RemoteUndoSnapshot {
  noteId: string;
  remoteRev: number;
  prevTitle: string;
  prevBlocks: Block[];
}

function isDocBlank(blocks: Block[]): boolean {
  return blocks.every((b) => b.type !== 'divider' && b.text.trim().length === 0);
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

  // Calm / typing states
  const [isCalm, setIsCalm] = useState(false);
  const [isTyping, setIsTyping] = useState(false);
  const [isComposingState, setIsComposingState] = useState(false);

  // Rename state
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  // Upward popovers: context menu & [⌃] folio deck
  const [ctxMenu, setCtxMenu] = useState<{ noteId: string; x: number } | null>(null);
  const [folioOpen, setFolioOpen] = useState(false);
  const [folioTab, setFolioTab] = useState<'active' | 'archived'>('active');

  // Overflow & active-tab-out-of-view detection
  const [overflowLeft, setOverflowLeft] = useState(false);
  const [overflowRight, setOverflowRight] = useState(false);
  const [activeOffscreen, setActiveOffscreen] = useState(false);

  // Background remote update ribbon breathe
  const [breathingIds, setBreathingIds] = useState<Set<string>>(() => new Set());

  // Drag-to-reorder state
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const dragStateRef = useRef<{
    id: string;
    startX: number;
    active: boolean;
  } | null>(null);

  // External update undo (invalidated on local edit!), conflict bar, pending deferred delete, & toast
  const [remoteUndo, setRemoteUndo] = useState<RemoteUndoSnapshot | null>(null);
  const [conflicts, setConflicts] = useState<MergeConflict[]>([]);
  const [pendingAction, setPendingAction] = useState<PendingDeleteAction | null>(null);
  const [pendingPaused, setPendingPaused] = useState(false);
  const [toast, setToast] = useState<{ text: string; amberDot?: boolean } | null>(null);

  // Refs for race-free persistence, IME guard, timers, and DOM metrics
  const activeNoteIdRef = useRef<string>('today');
  const baseDocRef = useRef<NoteReadView | null>(null);
  const lastSavedRevRef = useRef<number>(0);
  const prevRevMapRef = useRef<Map<string, number>>(new Map());
  const suppressUpdateRef = useRef<boolean>(false);
  const isComposingRef = useRef<boolean>(false);
  const pendingExternalSyncRef = useRef<boolean>(false);
  const dirtyRef = useRef<boolean>(false);
  const saveTimerRef = useRef<number | null>(null);
  const shimmerTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const undoTimerRef = useRef<number | null>(null);
  const calmTimerRef = useRef<number | null>(null);
  const typingTimerRef = useRef<number | null>(null);
  const pendingActionRef = useRef<PendingDeleteAction | null>(null);
  const pendingTimerRef = useRef<number | null>(null);
  const pendingRemainingRef = useRef<number>(5000);
  const pendingStartedAtRef = useRef<number>(0);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const dockScrollRef = useRef<HTMLDivElement | null>(null);
  const tabBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const showToast = useCallback((text: string, ms = 2400, amberDot = false) => {
    setToast({ text, amberDot });
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), ms);
  }, []);

  const triggerRibbonBreathe = useCallback((noteId: string, ms = 2200) => {
    setBreathingIds((prev) => {
      const next = new Set(prev);
      next.add(noteId);
      return next;
    });
    window.setTimeout(() => {
      setBreathingIds((prev) => {
        if (!prev.has(noteId)) return prev;
        const next = new Set(prev);
        next.delete(noteId);
        return next;
      });
    }, ms);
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
      // Astra anti-clobber rule: invalidate external-update undo immediately upon any local edit!
      setRemoteUndo(null);
      if (undoTimerRef.current) {
        window.clearTimeout(undoTimerRef.current);
        undoTimerRef.current = null;
      }

      setIsTyping(true);
      if (typingTimerRef.current) window.clearTimeout(typingTimerRef.current);
      typingTimerRef.current = window.setTimeout(() => setIsTyping(false), 900);

      dirtyRef.current = true;
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        void flushSaveRef.current();
      }, 260);
    },
  });

  // Compute visible lists excluding any pending-delete hidden item
  const visibleNotes = useMemo(() => {
    if (pendingAction?.kind === 'delete' && !pendingAction.wasArchived) {
      return notes.filter((n) => n.id !== pendingAction.note.id);
    }
    return notes;
  }, [notes, pendingAction]);

  const visibleArchived = useMemo(() => {
    if (pendingAction?.kind === 'delete' && pendingAction.wasArchived) {
      return archivedNotes.filter((n) => n.id !== pendingAction.note.id);
    }
    return archivedNotes;
  }, [archivedNotes, pendingAction]);

  const updateDockMetrics = useCallback(() => {
    const el = dockScrollRef.current;
    if (!el) return;
    setOverflowLeft(el.scrollLeft > 2);
    setOverflowRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 2);

    const activeBtn = tabBtnRefs.current.get(activeNoteIdRef.current);
    if (activeBtn) {
      const containerRect = el.getBoundingClientRect();
      const btnRect = activeBtn.getBoundingClientRect();
      const off =
        btnRect.right < containerRect.left + 8 || btnRect.left > containerRect.right - 8;
      setActiveOffscreen(off);
    } else {
      setActiveOffscreen(false);
    }
  }, []);

  const refreshNoteLists = useCallback(async (detectExternal = false) => {
    const all = await slipApi.listNotes(true);
    const open = all.filter((n) => !n.archived);
    const arch = all.filter((n) => n.archived);

    if (detectExternal) {
      for (const n of open) {
        const prevRev = prevRevMapRef.current.get(n.id);
        if (prevRev !== undefined && n.rev > prevRev && n.id !== activeNoteIdRef.current) {
          triggerRibbonBreathe(n.id, 6000);
        }
      }
    }
    const nextMap = new Map<string, number>();
    for (const n of all) nextMap.set(n.id, n.rev);
    prevRevMapRef.current = nextMap;

    setNotes(open);
    setArchivedNotes(arch);
    return all;
  }, [triggerRibbonBreathe]);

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
        // Ignore selection restore failure if doc shrank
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
      setRemoteUndo(null);
      setBreathingIds((prev) => {
        if (!prev.has(doc.id)) return prev;
        const next = new Set(prev);
        next.delete(doc.id);
        return next;
      });
      applyDocToEditor(doc);
      await slipApi.setActiveNote(doc.id).catch(() => {});

      window.requestAnimationFrame(() => {
        const btn = tabBtnRefs.current.get(doc.id);
        btn?.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
        updateDockMetrics();
      });
    },
    [applyDocToEditor, updateDockMetrics],
  );

  const handleExternalChange = useCallback(async () => {
    if (!editor || !baseDocRef.current) return;
    if (isComposingRef.current) {
      pendingExternalSyncRef.current = true;
      return;
    }

    const noteId = activeNoteIdRef.current;
    await refreshNoteLists(true);
    const remote = await slipApi.readNote(noteId).catch(() => null);
    if (!remote) return;

    if (remote.rev <= lastSavedRevRef.current) {
      return;
    }

    const prevSnapshot: RemoteUndoSnapshot = {
      noteId: baseDocRef.current.id,
      remoteRev: remote.rev,
      prevTitle: baseDocRef.current.title,
      prevBlocks: baseDocRef.current.blocks,
    };

    if (!dirtyRef.current) {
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
        setRemoteUndo(prevSnapshot);
        if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current);
        undoTimerRef.current = window.setTimeout(() => setRemoteUndo(null), 6000);
      }
      return;
    }

    // Unsaved local edits -> Rust slip-core 3-way merge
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
      setRemoteUndo(prevSnapshot);
      if (undoTimerRef.current) window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = window.setTimeout(() => setRemoteUndo(null), 6000);
    }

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
      void refreshNoteLists(false);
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

  // Commit any pending deferred delete (enforces strict CAS in slip-core!)
  const commitPendingAction = useCallback(async () => {
    const action = pendingActionRef.current;
    if (!action) return;
    pendingActionRef.current = null;
    if (pendingTimerRef.current) {
      window.clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = null;
    }
    setPendingAction(null);
    setPendingPaused(false);

    if (action.kind === 'delete') {
      try {
        await slipApi.deleteNote(action.note.id, action.expectedRev);
        await refreshNoteLists(false);
      } catch (err) {
        const msg = String(err);
        await refreshNoteLists(false);
        if (msg.includes('CONFLICT')) {
          triggerRibbonBreathe(action.note.id, 2200);
          showToast(`「${action.note.title}」刚被外部更新，已取消删除`, 3500, true);
        } else if (msg.includes('LIMIT_EXCEEDED')) {
          showToast(`仅剩最后一张便签，已保留「${action.note.title}」`, 3500, true);
        } else {
          showToast(`未能删除「${action.note.title}」`, 2600);
        }
      }
    }
    // For 'archive' and 'clear', disk state was already committed optimistically; expiry simply closes undo pill.
  }, [refreshNoteLists, showToast, triggerRibbonBreathe]);

  const schedulePendingAction = useCallback(
    (action: PendingDeleteAction, durationMs = 5000) => {
      pendingActionRef.current = action;
      pendingRemainingRef.current = durationMs;
      pendingStartedAtRef.current = Date.now();
      setPendingAction(action);
      setPendingPaused(false);
      if (pendingTimerRef.current) window.clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = window.setTimeout(() => {
        void commitPendingAction();
      }, durationMs);
    },
    [commitPendingAction],
  );

  const handleUndoPendingAction = useCallback(async () => {
    const action = pendingActionRef.current;
    if (!action) return;
    pendingActionRef.current = null;
    if (pendingTimerRef.current) {
      window.clearTimeout(pendingTimerRef.current);
      pendingTimerRef.current = null;
    }
    setPendingAction(null);
    setPendingPaused(false);

    if (action.kind === 'delete') {
      // Nothing was deleted on disk yet -> instant lossless restore!
      if (action.wasActive) {
        await loadNote(action.note.id);
      }
      showToast(`已撤销删除「${action.note.title}」`, 1600);
    } else if (action.kind === 'archive') {
      try {
        const latest = await slipApi.readNote(action.note.id);
        await slipApi.archiveNote(action.note.id, latest.rev, false);
        await refreshNoteLists(false);
        await loadNote(action.note.id);
        showToast(`已放回「${action.note.title}」`, 1600);
      } catch {
        showToast('撤销归档失败');
      }
    } else if (action.kind === 'clear') {
      try {
        const latest = await slipApi.readNote(action.noteId);
        const restored = await slipApi.saveBlocks(
          action.noteId,
          latest.rev,
          action.prevBlocks.map((b) => ({
            id: b.id,
            type: b.type,
            indent: b.indent,
            text: b.text,
            checked: b.checked,
          })),
        );
        if (action.noteId === activeNoteIdRef.current) {
          baseDocRef.current = restored;
          lastSavedRevRef.current = restored.rev;
          setActiveDoc(restored);
          applyDocToEditor(restored);
        }
        await refreshNoteLists(false);
        showToast(`已恢复「${action.title}」内容`, 1600);
      } catch {
        showToast('恢复内容失败');
      }
    }
  }, [applyDocToEditor, loadNote, refreshNoteLists, showToast]);

  const pausePendingTimer = () => {
    if (!pendingActionRef.current || !pendingTimerRef.current) return;
    window.clearTimeout(pendingTimerRef.current);
    pendingTimerRef.current = null;
    const elapsed = Date.now() - pendingStartedAtRef.current;
    pendingRemainingRef.current = Math.max(400, pendingRemainingRef.current - elapsed);
    setPendingPaused(true);
  };

  const resumePendingTimer = () => {
    if (!pendingActionRef.current || pendingTimerRef.current) return;
    pendingStartedAtRef.current = Date.now();
    setPendingPaused(false);
    pendingTimerRef.current = window.setTimeout(() => {
      void commitPendingAction();
    }, pendingRemainingRef.current);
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
      const all = await refreshNoteLists(false);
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

  // Apply theme attribute
  useEffect(() => {
    document.documentElement.dataset.theme = prefs.theme;
  }, [prefs.theme]);

  // Focus & select all text when entering rename mode
  useEffect(() => {
    if (renamingId && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [renamingId]);

  // Chinese IME composition guard on editor DOM
  useEffect(() => {
    if (!editor) return;
    const dom = editor.view.dom;
    const onStart = () => {
      isComposingRef.current = true;
      setIsComposingState(true);
    };
    const onEnd = () => {
      isComposingRef.current = false;
      setIsComposingState(false);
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

  // Recalculate dock overflow & close context menu on window resize / DPR change
  useEffect(() => {
    const onResize = () => {
      setCtxMenu(null);
      updateDockMetrics();
    };
    window.addEventListener('resize', onResize);
    updateDockMetrics();
    return () => window.removeEventListener('resize', onResize);
  }, [updateDockMetrics, visibleNotes.length, activeNoteId]);

  // Close popovers on outside click
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (ctxMenu && !target.closest('.slip-ctx-menu')) {
        setCtxMenu(null);
      }
      if (folioOpen && !target.closest('.slip-folio-pop') && !target.closest('.slip-folio-trigger')) {
        setFolioOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [ctxMenu, folioOpen]);

  const handleTogglePin = useCallback(async () => {
    const next: Prefs = { ...prefs, alwaysOnTop: !prefs.alwaysOnTop };
    const saved = await slipApi.savePrefs(next);
    setPrefs(saved);
    showToast(saved.alwaysOnTop ? '已置顶' : '已取消置顶', 1400);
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
    if (pendingActionRef.current) {
      await commitPendingAction();
    }
    if (visibleNotes.length >= 7) {
      showToast('已达 7 张便签上限，可右键归档或删除旧便签');
      return;
    }
    const used = new Set(visibleNotes.map((n) => n.color));
    const color =
      TAB_COLORS.find((c) => !used.has(c)) ?? TAB_COLORS[visibleNotes.length % TAB_COLORS.length];
    try {
      const created = await slipApi.createNote(`便签 ${visibleNotes.length + 1}`, color);
      await refreshNoteLists(false);
      await loadNote(created.id);
      setFolioOpen(false);
      setRenamingId(created.id);
      setRenameDraft(created.title);
    } catch {
      showToast('已达到 7 张便签上限');
    }
  }, [commitPendingAction, loadNote, refreshNoteLists, showToast, visibleNotes]);

  const startRename = useCallback((note: NoteSummary) => {
    setCtxMenu(null);
    setFolioOpen(false);
    setRenamingId(note.id);
    setRenameDraft(note.title);
  }, []);

  const commitRename = useCallback(async () => {
    const targetId = renamingId;
    const nextTitle = renameDraft.trim();
    setRenamingId(null);
    if (!targetId || !nextTitle) return;
    if (targetId === activeNoteIdRef.current && dirtyRef.current) {
      await flushSaveRef.current();
    }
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
    await refreshNoteLists(false);
  }, [refreshNoteLists, renameDraft, renamingId]);

  const handleRecolor = useCallback(
    async (noteId: string, color: string) => {
      setCtxMenu(null);
      if (noteId === activeNoteIdRef.current && dirtyRef.current) {
        await flushSaveRef.current();
      }
      const doc = await slipApi.readNote(noteId);
      if (doc.color === color) return;
      const saved = await slipApi.saveBlocks(
        noteId,
        doc.rev,
        doc.blocks.map((b) => ({
          id: b.id,
          type: b.type,
          indent: b.indent,
          text: b.text,
          checked: b.checked,
        })),
        undefined,
        color,
      );
      if (noteId === activeNoteIdRef.current) {
        baseDocRef.current = saved;
        lastSavedRevRef.current = saved.rev;
        setActiveDoc(saved);
      }
      await refreshNoteLists(false);
    },
    [refreshNoteLists],
  );

  const handleMoveNoteOrder = useCallback(
    async (noteId: string, dir: -1 | 1) => {
      setCtxMenu(null);
      const ids = visibleNotes.map((n) => n.id);
      const idx = ids.indexOf(noteId);
      const targetIdx = idx + dir;
      if (idx < 0 || targetIdx < 0 || targetIdx >= ids.length) return;
      const next = [...ids];
      const [moved] = next.splice(idx, 1);
      next.splice(targetIdx, 0, moved);
      await slipApi.reorderNotes(next);
      await refreshNoteLists(false);
    },
    [refreshNoteLists, visibleNotes],
  );

  const handleCopyPlainText = useCallback(
    async (noteId: string) => {
      setCtxMenu(null);
      if (noteId === activeNoteIdRef.current && dirtyRef.current) {
        await flushSaveRef.current();
      }
      const doc = await slipApi.readNote(noteId);
      await navigator.clipboard.writeText(doc.markdown || '').catch(() => {});
      showToast(`已复制「${doc.title}」纯文本`, 1500);
    },
    [showToast],
  );

  const handleArchiveNote = useCallback(
    async (note: NoteSummary) => {
      setCtxMenu(null);
      if (pendingActionRef.current) {
        await commitPendingAction();
      }
      if (visibleNotes.length <= 1) {
        showToast('至少保留一张便签');
        return;
      }
      if (note.id === activeNoteIdRef.current && dirtyRef.current) {
        await flushSaveRef.current();
      }
      const latest = await slipApi.readNote(note.id);
      await slipApi.archiveNote(note.id, latest.rev, true);
      const all = await refreshNoteLists(false);
      if (note.id === activeNoteIdRef.current) {
        const nextOpen = all.find((n) => !n.archived && n.id !== note.id);
        if (nextOpen) await loadNote(nextOpen.id);
      }
      schedulePendingAction({ kind: 'archive', note, expectedRev: latest.rev + 1 }, 4500);
    },
    [commitPendingAction, loadNote, refreshNoteLists, schedulePendingAction, showToast, visibleNotes.length],
  );

  const handleUnarchive = useCallback(
    async (note: NoteSummary) => {
      if (pendingActionRef.current) {
        await commitPendingAction();
      }
      if (visibleNotes.length >= 7) {
        showToast('已满 7 张便签，请先归档或删除一张');
        return;
      }
      await slipApi.archiveNote(note.id, note.rev, false);
      await refreshNoteLists(false);
      await loadNote(note.id);
      setFolioOpen(false);
      showToast(`已放回「${note.title}」`, 1600);
    },
    [commitPendingAction, loadNote, refreshNoteLists, showToast, visibleNotes.length],
  );

  // Unified Delete / Clear flow with IME wait + in-flight save flush + CAS 5s undo!
  const handleDeleteOrClear = useCallback(
    async (note: NoteSummary) => {
      setCtxMenu(null);
      if (isComposingRef.current) {
        showToast('请先完成输入法组字再删除', 1600);
        return;
      }
      if (pendingActionRef.current) {
        await commitPendingAction();
      }
      if (note.id === activeNoteIdRef.current) {
        if (saveTimerRef.current) {
          window.clearTimeout(saveTimerRef.current);
          saveTimerRef.current = null;
        }
        if (dirtyRef.current) {
          await flushSaveRef.current();
        }
      }

      const latest = await slipApi.readNote(note.id);
      const blank = isDocBlank(latest.blocks);

      // Last open note -> degrade to "Clear Content" (never delete last shell!)
      if (!note.archived && visibleNotes.length <= 1) {
        if (blank) {
          showToast('已是空白便签', 1400);
          return;
        }
        const cleared = await slipApi.saveBlocks(note.id, latest.rev, [
          { id: makeBlockId(), type: 'text', indent: 0, text: '', checked: false },
        ]);
        baseDocRef.current = cleared;
        lastSavedRevRef.current = cleared.rev;
        setActiveDoc(cleared);
        applyDocToEditor(cleared);
        await refreshNoteLists(false);
        schedulePendingAction(
          {
            kind: 'clear',
            noteId: note.id,
            title: latest.title,
            prevBlocks: latest.blocks,
            expectedRev: cleared.rev,
          },
          5000,
        );
        return;
      }

      // Blank open note -> instant CAS-guarded delete!
      if (!note.archived && blank) {
        try {
          const wasActive = note.id === activeNoteIdRef.current;
          await slipApi.deleteNote(note.id, latest.rev);
          const all = await refreshNoteLists(false);
          if (wasActive) {
            const nextOpen = all.find((n) => !n.archived && n.id !== note.id);
            if (nextOpen) await loadNote(nextOpen.id);
          }
          showToast(`已删除「${latest.title}」`, 1500);
        } catch (err) {
          await refreshNoteLists(false);
          if (String(err).includes('CONFLICT')) {
            triggerRibbonBreathe(note.id, 2200);
            showToast(`「${latest.title}」刚被外部更新，已取消删除`, 3500, true);
          } else {
            showToast('删除未完成，请重试');
          }
        }
        return;
      }

      // Non-empty note or archived note -> hide in UI + 5s deferred CAS commit!
      const wasActive = !note.archived && note.id === activeNoteIdRef.current;
      if (wasActive) {
        const nextOpen = visibleNotes.find((n) => n.id !== note.id);
        if (nextOpen) {
          await loadNote(nextOpen.id);
        }
      }
      schedulePendingAction(
        {
          kind: 'delete',
          note: { ...note, title: latest.title },
          expectedRev: latest.rev,
          wasActive,
          wasArchived: note.archived,
        },
        5000,
      );
    },
    [
      applyDocToEditor,
      commitPendingAction,
      loadNote,
      refreshNoteLists,
      schedulePendingAction,
      showToast,
      triggerRibbonBreathe,
      visibleNotes,
    ],
  );

  // Undo last external change using in-memory pre-change snapshot (zero disk history dependency!)
  const handleUndoRemote = async () => {
    const snap = remoteUndo;
    if (!snap || !baseDocRef.current || baseDocRef.current.id !== snap.noteId) return;
    if (baseDocRef.current.rev !== snap.remoteRev) {
      setRemoteUndo(null);
      return;
    }
    try {
      const saved = await slipApi.saveBlocks(
        snap.noteId,
        snap.remoteRev,
        snap.prevBlocks.map((b) => ({
          id: b.id,
          type: b.type,
          indent: b.indent,
          text: b.text,
          checked: b.checked,
        })),
        snap.prevTitle,
      );
      baseDocRef.current = saved;
      lastSavedRevRef.current = saved.rev;
      setActiveDoc(saved);
      setRemoteUndo(null);
      applyDocToEditor(saved);
      await refreshNoteLists(false);
      showToast('已撤回外部改动', 1600);
    } catch {
      setRemoteUndo(null);
      showToast('撤回失败，请查看最新内容');
    }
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

  // Tauri FS watcher, tray actions, and pre-quit pending delete flush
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
    void slipApi.onFlushBeforeQuit(() => {
      void commitPendingAction();
    }).then((u) => unlisteners.push(u));
    return () => {
      for (const u of unlisteners) u();
    };
  }, [commitPendingAction, handleCreateNote, handleExternalChange, handleTogglePin]);

  // Global keyboard shortcuts inside Slip window
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key >= '1' && e.key <= '7') {
        const idx = Number(e.key) - 1;
        if (visibleNotes[idx]) {
          e.preventDefault();
          void loadNote(visibleNotes[idx].id);
        }
      } else if (e.ctrlKey && e.key === 'Tab') {
        if (visibleNotes.length > 1) {
          e.preventDefault();
          const curIdx = visibleNotes.findIndex((n) => n.id === activeNoteIdRef.current);
          const delta = e.shiftKey ? -1 : 1;
          const nextIdx = (curIdx + delta + visibleNotes.length) % visibleNotes.length;
          void loadNote(visibleNotes[nextIdx].id);
        }
      } else if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === 'n' || e.key === 'N')) {
        e.preventDefault();
        void handleCreateNote();
      } else if (e.ctrlKey && !e.shiftKey && !e.altKey && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        setCtxMenu(null);
        setFolioOpen((v) => !v);
      } else if (e.key === 'F2' && !renamingId) {
        const cur = visibleNotes.find((n) => n.id === activeNoteIdRef.current);
        if (cur) {
          e.preventDefault();
          startRename(cur);
        }
      } else if (e.ctrlKey && e.shiftKey && (e.key === 'P' || e.key === 'p')) {
        e.preventDefault();
        void handleTogglePin();
      } else if (e.key === 'Escape') {
        if (ctxMenu) {
          e.preventDefault();
          setCtxMenu(null);
        } else if (folioOpen) {
          e.preventDefault();
          setFolioOpen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    ctxMenu,
    folioOpen,
    handleCreateNote,
    handleTogglePin,
    loadNote,
    renamingId,
    startRename,
    visibleNotes,
  ]);

  // Horizontal drag-to-reorder on bottom washi dock (>= 6px threshold)
  const handleTabPointerDown = (e: React.PointerEvent, noteId: string) => {
    if (e.button !== 0 || renamingId === noteId || visibleNotes.length <= 1) return;
    dragStateRef.current = { id: noteId, startX: e.clientX, active: false };

    const onMove = (mv: PointerEvent) => {
      const ds = dragStateRef.current;
      if (!ds) return;
      if (!ds.active && Math.abs(mv.clientX - ds.startX) >= 6) {
        ds.active = true;
        setDraggingId(ds.id);
      }
      if (!ds.active) return;

      // Determine which sibling tab we're hovering over
      const ids = visibleNotes.map((n) => n.id);
      const curIdx = ids.indexOf(ds.id);
      if (curIdx < 0) return;
      for (let i = 0; i < ids.length; i++) {
        if (i === curIdx) continue;
        const btn = tabBtnRefs.current.get(ids[i]);
        if (!btn) continue;
        const rect = btn.getBoundingClientRect();
        const mid = rect.left + rect.width / 2;
        if ((i < curIdx && mv.clientX < mid) || (i > curIdx && mv.clientX > mid)) {
          const next = [...ids];
          const [moved] = next.splice(curIdx, 1);
          next.splice(i, 0, moved);
          ds.startX = mv.clientX;
          void slipApi.reorderNotes(next).then(() => refreshNoteLists(false));
          break;
        }
      }
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      if (dragStateRef.current?.active) {
        // Suppress trailing click right after drag
        window.setTimeout(() => setDraggingId(null), 50);
      } else {
        setDraggingId(null);
      }
      dragStateRef.current = null;
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const handleCrownMouseDown = (e: React.MouseEvent<HTMLElement>) => {
    const target = e.target as HTMLElement;
    if (target.closest('button')) return;
    if (e.buttons === 1) {
      void slipApi.startDragging();
    }
  };

  const openContextMenu = (e: React.MouseEvent, noteId: string) => {
    e.preventDefault();
    e.stopPropagation();
    setFolioOpen(false);
    const shellRect = shellRef.current?.getBoundingClientRect();
    const rawX = shellRect ? e.clientX - shellRect.left : 16;
    const maxX = Math.max(10, (shellRect?.width ?? 388) - 170);
    setCtxMenu({ noteId, x: Math.max(10, Math.min(rawX - 70, maxX)) });
  };

  const activeNoteSummary = useMemo(
    () => visibleNotes.find((n) => n.id === activeNoteId) ?? null,
    [visibleNotes, activeNoteId],
  );

  const ctxNote = useMemo(
    () => (ctxMenu ? visibleNotes.find((n) => n.id === ctxMenu.noteId) ?? null : null),
    [ctxMenu, visibleNotes],
  );
  const ctxIdx = ctxNote ? visibleNotes.findIndex((n) => n.id === ctxNote.id) : -1;
  const ctxIsLastOpen = visibleNotes.length <= 1;
  const ctxIsBlankActive =
    ctxNote && ctxNote.id === activeNoteId && activeDoc ? isDocBlank(activeDoc.blocks) : false;

  const showFolioTrigger =
    visibleNotes.length >= 4 || overflowLeft || overflowRight || visibleArchived.length > 0;

  return (
    <div
      ref={shellRef}
      className={[
        'slip-shell',
        isCalm && !folioOpen && !ctxMenu && !renamingId ? 'is-calm' : 'is-hot',
        isTyping ? 'is-typing' : '',
        isComposingState ? 'is-composing' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      onMouseEnter={() => {
        if (calmTimerRef.current) {
          window.clearTimeout(calmTimerRef.current);
          calmTimerRef.current = null;
        }
        setIsCalm(false);
      }}
      onMouseLeave={() => {
        if (folioOpen || ctxMenu || renamingId) return;
        if (calmTimerRef.current) window.clearTimeout(calmTimerRef.current);
        calmTimerRef.current = window.setTimeout(() => setIsCalm(true), 1150);
      }}
    >
      {/* Top Quiet Crown (28px): pure paper drag strip + 3 minimal OS controls */}
      <header className="slip-crown" onMouseDown={handleCrownMouseDown}>
        <div className="slip-crown-drag">
          {activeOffscreen && activeNoteSummary && (
            <button
              type="button"
              className="slip-offscreen-pill"
              title="回到当前页签"
              onClick={() => {
                const btn = tabBtnRefs.current.get(activeNoteSummary.id);
                btn?.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
              }}
            >
              <span
                className="slip-offscreen-dot"
                style={{ background: `var(--tab-${activeNoteSummary.color})` }}
              />
              <span>{activeNoteSummary.title}</span>
            </button>
          )}
        </div>

        <div className="slip-crown-actions">
          <button
            type="button"
            className={`slip-crown-btn ${prefs.alwaysOnTop ? 'is-pinned' : ''}`}
            title={prefs.alwaysOnTop ? '取消置顶 (Ctrl+Shift+P)' : '置顶窗口 (Ctrl+Shift+P)'}
            onClick={() => void handleTogglePin()}
          >
            <svg viewBox="0 0 16 16" width="12.5" height="12.5" fill="none">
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
            className="slip-crown-btn"
            title={prefs.theme === 'paper' ? '切换到柔墨暗色' : '切换到暖纸亮色'}
            onClick={() => void handleToggleTheme()}
          >
            {prefs.theme === 'paper' ? (
              <svg viewBox="0 0 16 16" width="12.5" height="12.5" fill="none">
                <path
                  d="M12.6 9.5A5 5 0 0 1 6.5 3.4A5.1 5.1 0 1 0 12.6 9.5Z"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinejoin="round"
                />
              </svg>
            ) : (
              <svg viewBox="0 0 16 16" width="12.5" height="12.5" fill="none">
                <circle cx="8" cy="8" r="2.7" stroke="currentColor" strokeWidth="1.25" />
                <path
                  d="M8 2.2V3.3M8 12.7V13.8M2.2 8H3.3M12.7 8H13.8M3.9 3.9L4.7 4.7M11.3 11.3L12.1 12.1M12.1 3.9L11.3 4.7M4.7 11.3L3.9 12.1"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                />
              </svg>
            )}
          </button>

          <button
            type="button"
            className="slip-crown-btn is-hide-btn"
            title="隐藏到托盘 (Ctrl+Alt+N 唤起)"
            onClick={() => void slipApi.hideWindow()}
          >
            <svg viewBox="0 0 16 16" width="12.5" height="12.5" fill="none">
              <path d="M3.5 8.5H12.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
          </button>
        </div>
      </header>

      {/* Quiet Main Paper Canvas */}
      <main
        className="slip-paper"
        onClick={(e) => {
          if (e.target === e.currentTarget && editor) {
            editor.commands.focus('end');
          }
        }}
      >
        <EditorContent editor={editor} className="slip-editor-host" />
        <div className="slip-paper-fade" aria-hidden="true" />
      </main>

      {/* Non-destructive same-block conflict compare bar (bottom: 46px) */}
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

      {/* Subtle Floating Toast / 5s Undo Bar (bottom: 46px — never collides with 36px dock!) */}
      {conflicts.length === 0 && (pendingAction || remoteUndo || toast) && (
        <div
          className={`slip-toast ${pendingAction ? 'has-progress' : ''} ${pendingPaused ? 'is-paused' : ''}`}
          onMouseEnter={pendingAction ? pausePendingTimer : undefined}
          onMouseLeave={pendingAction ? resumePendingTimer : undefined}
        >
          {pendingAction ? (
            <>
              <span>
                {pendingAction.kind === 'delete'
                  ? `已删除「${pendingAction.note.title}」`
                  : pendingAction.kind === 'archive'
                    ? `已归档「${pendingAction.note.title}」`
                    : `已清空「${pendingAction.title}」`}
              </span>
              <button
                type="button"
                className="slip-toast-action"
                onClick={() => void handleUndoPendingAction()}
              >
                撤销
              </button>
              <span
                key={`${pendingAction.kind}-${pendingAction.kind === 'clear' ? pendingAction.noteId : pendingAction.note.id}`}
                className="slip-toast-progress"
              />
            </>
          ) : remoteUndo ? (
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
          ) : toast ? (
            <>
              {toast.amberDot && <span className="slip-toast-dot" />}
              <span>{toast.text}</span>
            </>
          ) : null}
        </div>
      )}

      {/* Upward Right-Click Tab Context Menu (bottom: 42px) */}
      {ctxMenu && ctxNote && (
        <div
          className="slip-ctx-menu"
          style={{ left: `${ctxMenu.x}px` }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="slip-ctx-palette" role="group" aria-label="和纸色签">
            {TAB_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                className={`slip-color-dot ${ctxNote.color === c ? 'is-selected' : ''}`}
                style={{ '--swatch': `var(--tab-${c})` } as React.CSSProperties}
                title={c}
                onClick={() => void handleRecolor(ctxNote.id, c)}
              />
            ))}
          </div>

          <button
            type="button"
            className="slip-ctx-item"
            onClick={() => startRename(ctxNote)}
          >
            <span>重命名</span>
            <kbd>F2</kbd>
          </button>

          {visibleNotes.length > 1 && (
            <div className="slip-ctx-reorder">
              <span>移序</span>
              <div className="slip-ctx-reorder-btns">
                <button
                  type="button"
                  disabled={ctxIdx <= 0}
                  onClick={() => void handleMoveNoteOrder(ctxNote.id, -1)}
                  title="向左前移"
                >
                  ←
                </button>
                <button
                  type="button"
                  disabled={ctxIdx < 0 || ctxIdx >= visibleNotes.length - 1}
                  onClick={() => void handleMoveNoteOrder(ctxNote.id, 1)}
                  title="向右后移"
                >
                  →
                </button>
              </div>
            </div>
          )}

          <button
            type="button"
            className="slip-ctx-item"
            onClick={() => void handleCopyPlainText(ctxNote.id)}
          >
            <span>复制纯文本</span>
          </button>

          <div className="slip-ctx-sep" />

          <button
            type="button"
            className="slip-ctx-item"
            disabled={ctxIsLastOpen}
            title={ctxIsLastOpen ? '至少保留一张便签' : '归档此便签'}
            onClick={() => void handleArchiveNote(ctxNote)}
          >
            <span>归档便签</span>
          </button>

          <button
            type="button"
            className="slip-ctx-item is-danger"
            disabled={ctxIsLastOpen && ctxIsBlankActive}
            title={
              ctxIsLastOpen
                ? ctxIsBlankActive
                  ? '已是空白便签'
                  : '清空当前便签正文'
                : '彻底删除此便签'
            }
            onClick={() => void handleDeleteOrClear(ctxNote)}
          >
            <span>{ctxIsLastOpen ? '清空内容' : '删除便签'}</span>
          </button>
        </div>
      )}

      {/* Upward [⌃] Folio Deck Overview Popover (Active Stack + Archived Notes) */}
      {folioOpen && (
        <div className="slip-folio-pop" onClick={(e) => e.stopPropagation()}>
          <div className="slip-folio-head">
            <button
              type="button"
              className={`slip-folio-tab ${folioTab === 'active' ? 'is-active' : ''}`}
              onClick={() => setFolioTab('active')}
            >
              <span>当前纸叠 ({visibleNotes.length})</span>
              <span className="slip-folio-bar" />
            </button>
            <button
              type="button"
              className={`slip-folio-tab ${folioTab === 'archived' ? 'is-active' : ''}`}
              onClick={() => setFolioTab('archived')}
            >
              <span>已归档 ({visibleArchived.length})</span>
              <span className="slip-folio-bar" />
            </button>
          </div>

          <div className="slip-folio-list">
            {folioTab === 'active' &&
              visibleNotes.map((n, idx) => {
                const isActive = n.id === activeNoteId;
                const isLast = visibleNotes.length <= 1;
                return (
                  <div
                    key={n.id}
                    className={`slip-folio-row ${isActive ? 'is-active' : ''}`}
                  >
                    <button
                      type="button"
                      className="slip-folio-main"
                      onClick={() => {
                        setFolioOpen(false);
                        void loadNote(n.id);
                      }}
                    >
                      <span
                        className={`slip-folio-mark ${isActive ? 'is-bar' : 'is-dot'}`}
                        style={{ background: `var(--tab-${n.color})` }}
                      />
                      <div className="slip-folio-text">
                        <div className="slip-folio-line1">
                          <span className="slip-folio-name">{n.title}</span>
                          <span className="slip-folio-kbd">^{idx + 1}</span>
                        </div>
                        {n.preview && <div className="slip-folio-preview">{n.preview}</div>}
                      </div>
                    </button>

                    <div className="slip-folio-ops">
                      {!isLast && (
                        <button
                          type="button"
                          className="slip-folio-op"
                          title="归档"
                          onClick={() => void handleArchiveNote(n)}
                        >
                          <svg viewBox="0 0 16 16" width="12.5" height="12.5" fill="none">
                            <rect x="2.2" y="3" width="11.6" height="2.6" rx="0.8" stroke="currentColor" strokeWidth="1.2" />
                            <path d="M3.4 5.6V12.2C3.4 12.7 3.8 13.1 4.3 13.1H11.7C12.2 13.1 12.6 12.7 12.6 12.2V5.6" stroke="currentColor" strokeWidth="1.2" />
                            <path d="M6.4 8.6H9.6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
                          </svg>
                        </button>
                      )}
                      <button
                        type="button"
                        className="slip-folio-op is-del"
                        title={isLast ? '清空内容' : '删除'}
                        onClick={() => void handleDeleteOrClear(n)}
                      >
                        <svg viewBox="0 0 16 16" width="12.5" height="12.5" fill="none">
                          <path d="M3 4.5H13M6 4.5V3.1C6 2.8 6.2 2.6 6.5 2.6H9.5C9.8 2.6 10 2.8 10 3.1V4.5M4.5 4.5L5.1 12.6C5.1 13 5.5 13.4 5.9 13.4H10.1C10.5 13.4 10.9 13 10.9 12.6L11.5 4.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </button>
                    </div>
                  </div>
                );
              })}

            {folioTab === 'archived' && (
              <>
                {visibleArchived.map((n) => (
                  <div key={n.id} className="slip-folio-row">
                    <div className="slip-folio-main is-static">
                      <span
                        className="slip-folio-mark is-dot"
                        style={{ background: `var(--tab-${n.color})` }}
                      />
                      <div className="slip-folio-text">
                        <div className="slip-folio-line1">
                          <span className="slip-folio-name">{n.title}</span>
                        </div>
                        {n.preview && <div className="slip-folio-preview">{n.preview}</div>}
                      </div>
                    </div>
                    <div className="slip-folio-ops">
                      <button
                        type="button"
                        className="slip-folio-op"
                        title="放回标签栏"
                        onClick={() => void handleUnarchive(n)}
                      >
                        <svg viewBox="0 0 16 16" width="12.5" height="12.5" fill="none">
                          <path d="M5.5 6.5L8 4L10.5 6.5M8 4V11.8M3.5 12.5H12.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        className="slip-folio-op is-del"
                        title="彻底删除"
                        onClick={() => void handleDeleteOrClear(n)}
                      >
                        <svg viewBox="0 0 16 16" width="12.5" height="12.5" fill="none">
                          <path d="M3 4.5H13M6 4.5V3.1C6 2.8 6.2 2.6 6.5 2.6H9.5C9.8 2.6 10 2.8 10 3.1V4.5M4.5 4.5L5.1 12.6C5.1 13 5.5 13.4 5.9 13.4H10.1C10.5 13.4 10.9 13 10.9 12.6L11.5 4.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </button>
                    </div>
                  </div>
                ))}
                {visibleArchived.length === 0 && (
                  <div className="slip-folio-empty">还没有已归档的便签</div>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* Bottom Washi Folio Dock (36px, or 32px slim single-sheet mode) */}
      <footer
        className={`slip-washi-dock ${visibleNotes.length <= 1 ? 'is-single' : ''}`}
        onWheel={(e) => {
          const el = dockScrollRef.current;
          if (!el) return;
          if (Math.abs(e.deltaY) > 0) {
            e.preventDefault();
            el.scrollLeft += e.deltaY;
            updateDockMetrics();
          }
        }}
      >
        <div
          ref={dockScrollRef}
          className={[
            'slip-dock-scroll',
            overflowLeft ? 'has-overflow-left' : '',
            overflowRight ? 'has-overflow-right' : '',
          ]
            .filter(Boolean)
            .join(' ')}
          role="tablist"
          onScroll={updateDockMetrics}
        >
          {visibleNotes.map((n, idx) => {
            const isActive = n.id === activeNoteId;
            const isBreathing = breathingIds.has(n.id);
            if (renamingId === n.id) {
              return (
                <input
                  key={n.id}
                  ref={renameInputRef}
                  className="slip-tab-rename"
                  value={renameDraft}
                  maxLength={14}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onBlur={() => void commitRename()}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void commitRename();
                    }
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      setRenamingId(null);
                    }
                  }}
                />
              );
            }
            return (
              <button
                key={n.id}
                ref={(el) => {
                  if (el) tabBtnRefs.current.set(n.id, el);
                  else tabBtnRefs.current.delete(n.id);
                }}
                type="button"
                role="tab"
                aria-selected={isActive}
                title={`${n.title} (Ctrl+${idx + 1} · 双击重命名 · 右键更多)`}
                className={[
                  'slip-washi-tab',
                  isActive ? 'is-active' : '',
                  draggingId === n.id ? 'is-dragging' : '',
                  isBreathing ? 'is-breathing' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                onPointerDown={(e) => handleTabPointerDown(e, n.id)}
                onClick={() => {
                  if (draggingId) return;
                  void loadNote(n.id);
                }}
                onDoubleClick={() => startRename(n)}
                onContextMenu={(e) => openContextMenu(e, n.id)}
              >
                <span className="slip-washi-label">{n.title}</span>
                <span
                  className="slip-washi-ribbon"
                  style={{ '--ribbon-color': `var(--tab-${n.color})` } as React.CSSProperties}
                />
              </button>
            );
          })}
        </div>

        <div className="slip-dock-fixed">
          <button
            type="button"
            className={`slip-dock-btn ${visibleNotes.length >= 7 ? 'is-capped' : ''}`}
            title={
              visibleNotes.length >= 7
                ? '已达 7 张上限，可右键归档或删除旧便签'
                : '新建便签 (Ctrl+N)'
            }
            onClick={() => void handleCreateNote()}
          >
            <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
              <path
                d="M8 3.2V12.8M3.2 8H12.8"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </button>

          {showFolioTrigger && (
            <button
              type="button"
              className={`slip-dock-btn slip-folio-trigger ${folioOpen ? 'is-accent' : ''}`}
              title="纸叠与归档全览 (Ctrl+K)"
              onClick={() => {
                setCtxMenu(null);
                setFolioOpen((v) => !v);
              }}
            >
              <svg viewBox="0 0 16 16" width="12" height="12" fill="none">
                <path
                  d="M4.2 9.8L8 6L11.8 9.8"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          )}
        </div>
      </footer>
    </div>
  );
}
