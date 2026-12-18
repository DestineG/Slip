export type BlockType = 'text' | 'heading' | 'check' | 'divider';

export interface Block {
  id: string;
  type: BlockType;
  indent: 0 | 1;
  text: string;
  checked: boolean;
  updatedAt: string;
  parentId?: string | null;
}

export interface BlockInput {
  id?: string | null;
  type: BlockType;
  indent: number;
  text: string;
  checked: boolean;
}

export interface NoteSummary {
  id: string;
  title: string;
  color: string;
  rev: number;
  archived: boolean;
  uncheckedCount: number;
  blockCount: number;
  preview: string;
  updatedAt: string;
}

export interface NoteReadView {
  id: string;
  title: string;
  color: string;
  rev: number;
  contentHash: string;
  casToken: string;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  blocks: Block[];
  markdown: string;
}

export interface NoteDocSnapshot {
  schemaVersion: number;
  id: string;
  title: string;
  color: string;
  rev: number;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  blocks: Block[];
}

export interface MetaDoc {
  schemaVersion: number;
  activeNoteId: string;
  noteOrder: string[];
  maxOpenNotes: number;
}

export interface HistoryEntry {
  rev: number;
  updatedAt: string;
  blockCount: number;
  preview: string;
}

export interface MergeConflict {
  blockId: string;
  base: Block | null;
  local: Block | null;
  remote: Block | null;
}

export interface MergeResult {
  mergedBlocks: Block[];
  conflicts: MergeConflict[];
  remoteChangedIds: string[];
}

export interface Prefs {
  theme: 'paper' | 'charcoal';
  alwaysOnTop: boolean;
  windowX?: number | null;
  windowY?: number | null;
  windowW?: number | null;
  windowH?: number | null;
  hotkey: string;
}
