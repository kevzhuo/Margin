import { create } from "zustand";
import { Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import {
  basename,
  dirname,
  flattenFiles,
  getBackend,
  isMarkdown,
  isPdf,
  isWithin,
  joinPath,
  relativePath,
  remapPath,
  stripExtension,
  type FileNode,
  type ImageFile,
  type VaultBackend,
  type WatchEvent,
} from "../backend";
import type { Heading } from "../editor/outline";
import { moveNoteMemory } from "../editor/noteMemory";
import type { TableMenuRequest } from "../editor/tableEdit";
import { fileNameFromTitle, isPlaceholderName, replaceTitle, titleFromDoc } from "./title";
import { ATTACHMENTS_DIR, MAX_ATTACHMENT_BYTES, attachmentName, imageMarkdown, isImageFile } from "./attachments";
import { SORT_LABELS, touchFile, type SortBy } from "./treeSort";
import { imageUsage, type ImageUse } from "./attachmentUsage";
import { applyEdits, linkNeedles, relinkEdits } from "./relink";
import {
  NO_TABS,
  activeTabOf,
  forgetInTabs,
  goToHistory,
  moveTab,
  neighbourTab,
  newTab,
  openInTabs,
  remapTabs,
  tabPath,
  withoutTab,
  type OpenTabs,
} from "./tabs";

const SORT_KEYS = Object.keys(SORT_LABELS) as SortBy[];

export type ThemePref = "system" | "light" | "dark";
export type SaveState = "idle" | "saving" | "saved" | "error";
export type LineWidth = "narrow" | "medium" | "wide";
export type FontFamily = "sans" | "serif" | "mono";

/** Caret and scroll position remembered per note. */
export interface ViewState {
  anchor: number;
  head: number;
  scrollTop: number;
}

/** Where to put the caret after a note opens (search hits, heading links). */
export interface Jump {
  path: string;
  /** 1-based line to jump to. */
  line?: number;
  /** Text to select on that line (case-insensitive). */
  query?: string;
  /** Absolute document position. */
  pos?: number;
  /** Heading slug (for `[text](#heading)` links). */
  heading?: string;
  /** Briefly highlight the target (default true). */
  flash?: boolean;
}

export interface Toast {
  id: number;
  message: string;
  kind: "info" | "error";
  leaving?: boolean;
}

/** The vault's images and the notes that use each, for the Attachments window. */
export interface AttachmentScan {
  images: ImageFile[];
  usage: Map<string, ImageUse[]>;
}

/** An entry in a PDF's own table of contents (its bookmarks). */
export interface PdfOutlineItem {
  title: string;
  /** 1-based page it points to. */
  page: number;
  /** Nesting depth, 0 at the top. */
  depth: number;
}

export interface ConfirmRequest {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  /** Start on the cancel button, so a stray Return changes nothing. For questions nobody asked to be asked. */
  focusCancel?: boolean;
}

const SETTINGS_KEY = "margin.settings.v1";

export const FONT_SIZE_DEFAULT = 16;
export const FONT_SIZE_MIN = 12;
export const FONT_SIZE_MAX = 24;
export const SIDEBAR_WIDTH_DEFAULT = 240;
export const SIDEBAR_WIDTH_MIN = 180;
export const SIDEBAR_WIDTH_MAX = 420;
const RECENT_MAX = 30;
const VIEW_STATES_MAX = 100;

interface Settings {
  theme: ThemePref;
  vaultRoot: string | null;
  lastNote: string | null;
  /** The file each open tab shows, in order. */
  openTabs: string[];
  sidebarOpen: boolean;
  outlineOpen: boolean;
  expandedDirs: Record<string, boolean>;
  sidebarWidth: number;
  fontSize: number;
  lineWidth: LineWidth;
  fontFamily: FontFamily;
  /** Use the whole editor area instead of a centered column. */
  fullWidth: boolean;
  /** The caret glides between positions instead of jumping. */
  smoothCaret: boolean;
  /** Typed quotes, `--` and `...` become curly quotes, dashes and ellipses. */
  smartTypography: boolean;
  /** How the sidebar orders notes. */
  sortBy: SortBy;
  /** Editing a note's first heading renames its file (and vice versa). */
  titleSync: boolean;
  focusMode: boolean;
  typewriter: boolean;
  recent: string[];
  /** Vaults opened before, most recent first, offered on the welcome screen. */
  recentVaults: string[];
  viewStates: Record<string, ViewState>;
}

const defaultSettings: Settings = {
  theme: "system",
  vaultRoot: null,
  lastNote: null,
  openTabs: [],
  sidebarOpen: true,
  outlineOpen: true,
  expandedDirs: {},
  sidebarWidth: SIDEBAR_WIDTH_DEFAULT,
  fontSize: FONT_SIZE_DEFAULT,
  lineWidth: "medium",
  fontFamily: "sans",
  fullWidth: false,
  smoothCaret: false,
  smartTypography: true,
  sortBy: "name",
  titleSync: true,
  focusMode: false,
  typewriter: false,
  recent: [],
  recentVaults: [],
  viewStates: {},
};

/** Settings about the open vault. The store starts without them, until the vault opens; `lastNote` is its `activePath` and `openTabs` its `tabs`. */
const VAULT_SETTINGS = ["vaultRoot", "lastNote", "openTabs"] as const;
/** Settings the store keeps under the same name. */
type StoredSetting = Exclude<keyof Settings, (typeof VAULT_SETTINGS)[number]>;
const STORED_SETTINGS = (Object.keys(defaultSettings) as (keyof Settings)[]).filter((k): k is StoredSetting => !(VAULT_SETTINGS as readonly string[]).includes(k));

function loadSettings(): Settings {
  try {
    const raw = globalThis.localStorage?.getItem(SETTINGS_KEY);
    if (raw) return { ...defaultSettings, ...(JSON.parse(raw) as Partial<Settings>) };
  } catch {
    // ignore
  }
  return { ...defaultSettings };
}

function saveSettings(s: Settings) {
  try {
    globalThis.localStorage?.setItem(SETTINGS_KEY, JSON.stringify(s));
  } catch {
    // ignore
  }
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** The saved settings the store starts with, with anything out of range corrected. */
function initialSettings(saved: Settings): Pick<Settings, StoredSetting> {
  const picked = Object.fromEntries(STORED_SETTINGS.map((k) => [k, saved[k]])) as Pick<Settings, StoredSetting>;
  return {
    ...picked,
    sidebarWidth: clamp(saved.sidebarWidth, SIDEBAR_WIDTH_MIN, SIDEBAR_WIDTH_MAX),
    fontSize: clamp(saved.fontSize, FONT_SIZE_MIN, FONT_SIZE_MAX),
    sortBy: SORT_KEYS.includes(saved.sortBy) ? saved.sortBy : "name",
  };
}

/** Every file and folder in a tree, depth first. */
function allNodes(nodes: FileNode[]): FileNode[] {
  return nodes.flatMap((n) => [n, ...allNodes(n.children ?? [])]);
}

export interface AppState extends OpenTabs {
  backend: VaultBackend | null;
  ready: boolean;
  vaultRoot: string | null;
  tree: FileNode[];
  /** The file on screen: the one the tab in front shows, once it has loaded. */
  activePath: string | null;
  /** Content of the active note as last loaded from the backend. */
  content: string | null;
  /** Bumped whenever `content` should replace the editor document. */
  contentVersion: number;
  dirty: boolean;
  saveState: SaveState;
  theme: ThemePref;
  sidebarOpen: boolean;
  outlineOpen: boolean;
  sidebarWidth: number;
  fontSize: number;
  lineWidth: LineWidth;
  fontFamily: FontFamily;
  fullWidth: boolean;
  smoothCaret: boolean;
  smartTypography: boolean;
  sortBy: SortBy;
  titleSync: boolean;
  focusMode: boolean;
  typewriter: boolean;
  /** The note reads as a finished page and can't be edited. Not remembered between launches. */
  readingMode: boolean;
  /** PDF zoom, where 1 fits the page to the window's width. */
  pdfZoom: number;
  /** The open PDF's table of contents, shown in the outline panel. */
  pdfOutline: PdfOutlineItem[];
  /** The page in the middle of the PDF viewer. */
  pdfPage: number;
  /** A page the viewer should scroll to; `seq` changes on every request. */
  pdfJump: { page: number; seq: number } | null;
  /** The row and column menu for a right-clicked table, while it's open. */
  tableMenu: TableMenuRequest | null;
  /** Whether each panel fits beside a comfortably wide editor right now. */
  sidebarFits: boolean;
  outlineFits: boolean;
  /** A panel that doesn't fit can still be opened over the editor. */
  sidebarPeek: boolean;
  outlinePeek: boolean;
  paletteOpen: boolean;
  /** Text the palette starts with; ">" opens it in command mode. */
  paletteSeed: string;
  /** What's picked in the palette opens in a new tab. */
  paletteNewTab: boolean;
  paletteVersion: number;
  settingsOpen: boolean;
  attachmentsOpen: boolean;
  headings: Heading[];
  /** Position of the heading whose section contains the caret, or null. */
  currentHeading: number | null;
  wordCount: number;
  /** Words in the current selection, 0 when the selection is empty. */
  selectionWords: number;
  expandedDirs: Record<string, boolean>;
  toasts: Toast[];
  confirmRequest: ConfirmRequest | null;
  editor: EditorView | null;
  renaming: string | null;
  recent: string[];
  recentVaults: string[];
  viewStates: Record<string, ViewState>;
  jump: Jump | null;
  jumpVersion: number;

  init(): Promise<void>;
  openVault(root?: string): Promise<void>;
  /** Open a vault from the welcome screen's list, dropping it from the list if it's gone. */
  openRecentVault(root: string): Promise<void>;
  /** Ask where to make a new vault, open it, and start its first note. */
  createVault(): Promise<void>;
  forgetVault(root: string): void;
  closeVault(): Promise<void>;
  refreshTree(): Promise<void>;
  /** Open a file in the tab in front, or go to the tab already showing it. `newTab` gives it a tab of its own. */
  openNote(path: string, opts?: { newTab?: boolean; jump?: Omit<Jump, "path"> }): Promise<void>;
  /** Back and forward through the files the tab in front has shown. */
  goBack(): Promise<void>;
  goForward(): Promise<void>;
  selectTab(id: number): Promise<void>;
  /** Close a tab, saving its note first if it's the one in front. The last tab stays. */
  closeTab(id: number): Promise<void>;
  /** Go to the next or previous tab, round at the ends. */
  cycleTab(delta: -1 | 1): Promise<void>;
  /** Move a tab to place `to` in the order. The tab in front stays in front. */
  moveTab(id: number, to: number): void;
  updateContent(doc: string): void;
  /** Save the open note now. Resolves to false if it couldn't be saved, after saying so. */
  flushSave(): Promise<boolean>;
  /**
   * Finish the open note's pending work: a rename after its title, then its
   * save. Run before closing, quitting or leaving the note. Resolves to false
   * if it couldn't be saved.
   */
  finishPending(): Promise<boolean>;
  /**
   * Create a note in `dir`, or by default in the open note's folder (the
   * vault's top level if none is open). With a name, the note is created under
   * that name; without one it is "Untitled" until you name it.
   */
  createNote(dir?: string, name?: string, opts?: { newTab?: boolean }): Promise<string | null>;
  createFolder(dir?: string): Promise<string | null>;
  /**
   * Copy images into the vault's attachments folder and return the Markdown
   * that embeds each one in the open note. Files that aren't images, or are
   * too large, are skipped with a message.
   */
  saveImages(files: File[]): Promise<string[]>;
  /** `updateHeading: false` skips retitling the note (used when the title itself drove the rename). */
  renamePath(path: string, newName: string, opts?: { updateHeading?: boolean }): Promise<void>;
  /** Rename the open note after its title if the two were in sync. Runs automatically after edits. */
  syncTitle(): Promise<void>;
  movePath(from: string, toDir: string): Promise<void>;
  deletePath(path: string): Promise<void>;
  revealPath(path: string): Promise<void>;
  copyPath(path: string): Promise<void>;
  /** Open a link in the browser, or the app that handles it, saying so when it can't be opened. */
  openOutside(url: string): Promise<void>;
  /**
   * The open note changed on disk. Margin's version always wins: its own saves
   * coming back are ignored, unsaved edits are kept and saved over the file,
   * and a note with nothing unsaved quietly reloads.
   */
  syncFromDisk(): Promise<void>;
  setTheme(theme: ThemePref): void;
  cycleTheme(): void;
  toggleSidebar(): void;
  toggleOutline(): void;
  setSidebarWidth(width: number): void;
  setFontSize(size: number): void;
  bumpFontSize(delta: number): void;
  setLineWidth(width: LineWidth): void;
  setFontFamily(family: FontFamily): void;
  setFullWidth(on: boolean): void;
  setSmoothCaret(on: boolean): void;
  setSmartTypography(on: boolean): void;
  setSortBy(by: SortBy): void;
  setReadingMode(on: boolean): void;
  /** Step the PDF zoom in or out, or back to fitting the width (0). */
  zoomPdf(direction: -1 | 0 | 1): void;
  /** Scroll the open PDF to a page. */
  goToPdfPage(page: number): void;
  setTitleSync(on: boolean): void;
  setFits(sidebarFits: boolean, outlineFits: boolean): void;
  closePeeks(): void;
  setFocusMode(on: boolean): void;
  setTypewriter(on: boolean): void;
  openPalette(seed?: string, opts?: { newTab?: boolean }): void;
  closePalette(): void;
  setSettingsOpen(open: boolean): void;
  setAttachmentsOpen(open: boolean): void;
  /** List the vault's images and find which notes use each (the open note as it is now). */
  scanAttachments(): Promise<AttachmentScan | null>;
  /**
   * Copy PDFs dropped from elsewhere into the vault: into `dir`, or the open
   * note's folder. Opens the last one. Resolves to the new paths.
   */
  addPdfs(files: File[], dir?: string): Promise<string[]>;
  /** Move images to the Trash. Resolves to the paths that were moved. */
  trashImages(paths: string[]): Promise<string[]>;
  setHeadings(headings: Heading[]): void;
  setCaret(head: number): void;
  setWordCount(count: number): void;
  setSelectionWords(count: number): void;
  toggleDir(path: string): void;
  setEditor(view: EditorView | null): void;
  setRenaming(path: string | null): void;
  saveViewState(path: string, state: ViewState): void;
  pushToast(message: string, kind?: Toast["kind"]): number;
  dismissToast(id: number): void;
  askConfirm(request: ConfirmRequest): Promise<boolean>;
  resolveConfirm(ok: boolean): void;
}

// Save scheduling lives outside the store so it never triggers renders.
let latestDoc: string | null = null;
let savedDoc: string | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let unwatch: (() => void) | null = null;
let treeRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let toastSeq = 0;
let initPromise: Promise<void> | null = null;
/** The open note's title as of its last load or rename; edits are compared against it. */
let syncedTitle: string | null = null;
let titleTimer: ReturnType<typeof setTimeout> | null = null;
let confirmResolver: ((ok: boolean) => void) | null = null;
/**
 * The tabs as they will be once the file being opened has loaded. The next
 * switch starts from these, so two quick presses of "next tab" move two along.
 */
let pendingTabs: OpenTabs | null = null;
/** Counts requests to show a file. Only the latest may finish; an earlier one whose file loads late must not replace it. */
let showRequest = 0;

/**
 * Saves, renames, moves and deletes run one at a time, in order. Otherwise an
 * autosave could land during a rename and recreate the old file, or two saves
 * could finish out of order and leave the older text on disk.
 */
let fileOps: Promise<unknown> = Promise.resolve();
function serially<T>(op: () => Promise<T>): Promise<T> {
  const run = fileOps.then(op, op);
  fileOps = run.catch(() => {});
  return run;
}

export const SAVE_DELAY_MS = 500;
/** Largest PDF that can be dropped in, in bytes. Bigger ones can still be copied into the folder in Finder. */
const MAX_PDF_BYTES = 500 * 1024 * 1024;
/** PDF zoom levels, as fractions of the fit-to-width size. */
export const PDF_ZOOM_STEPS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
/** How many vaults the welcome screen remembers. */
export const RECENT_VAULTS_MAX = 6;
/** Wait for a pause in typing before renaming a note after its title. */
export const TITLE_SYNC_MS = 700;
export const TOAST_MS = { info: 3500, error: 7000 } as const;
export const TOAST_EXIT_MS = 200;

export const useStore = create<AppState>((set, get) => {
  const settings = loadSettings();

  const persist = () => {
    const s = get();
    const stored = Object.fromEntries(STORED_SETTINGS.map((k) => [k, s[k]])) as Pick<Settings, StoredSetting>;
    saveSettings({ ...stored, vaultRoot: s.vaultRoot, lastNote: s.activePath, openTabs: s.tabs.map(tabPath) });
  };

  const fail = (message: string, e: unknown) => {
    get().pushToast(`${message}: ${e instanceof Error ? e.message : String(e)}`, "error");
  };

  /** Report a file that couldn't be deleted, with the backend's reason as a sentence. */
  const failDelete = (path: string, e: unknown) => {
    const name = stripExtension(basename(path));
    const what = get().backend?.kind === "tauri" ? `move “${name}” to the trash` : `delete “${name}”`;
    const reason = (e instanceof Error ? e.message : String(e)).trim().replace(/([^.!?])$/, "$1.");
    get().pushToast(`Could not ${what}. ${reason}`, "error");
  };

  const scheduleTreeRefresh = () => {
    if (treeRefreshTimer) clearTimeout(treeRefreshTimer);
    treeRefreshTimer = setTimeout(() => {
      treeRefreshTimer = null;
      void get().refreshTree();
    }, 150);
  };

  const onWatchEvent = (event: WatchEvent) => {
    const { activePath } = get();
    if (event.kind !== "modify") scheduleTreeRefresh();
    // Any kind of event can mean new text: editors that save by swapping in a
    // new file report a rename or a create. syncFromDisk ignores Margin's own
    // writes and a note that has moved away.
    if (activePath && event.paths.includes(activePath)) void get().syncFromDisk();
  };

  const openTabs = (): OpenTabs => {
    const { tabs, activeTab } = get();
    return { tabs, activeTab };
  };
  /** The tabs as last asked for, whether or not the file in front has loaded yet. */
  const latestTabs = () => pendingTabs ?? openTabs();

  /** Forget a file that's still loading: it's no longer wanted. */
  const cancelShow = () => {
    showRequest++;
    pendingTabs = null;
  };

  /** Leave nothing open: drop the note's text and whatever was still waiting to happen to it. */
  const clearNote = () => {
    cancelShow();
    latestDoc = savedDoc = syncedTitle = null;
    if (saveTimer) clearTimeout(saveTimer);
    if (titleTimer) clearTimeout(titleTimer);
    saveTimer = titleTimer = null;
    set({ activePath: null, content: null, dirty: false, saveState: "idle", headings: [], currentHeading: null, wordCount: 0, selectionWords: 0 });
  };

  /**
   * Save the open note before something else takes its place. When it can't be
   * saved, ask before its latest text is thrown away: "stay" means it has to
   * stay open.
   */
  const leaveNote = async (): Promise<"saved" | "discard" | "stay"> => {
    if (await get().finishPending()) return "saved";
    const discard = await get().askConfirm({
      title: `Leave “${noteTitle(get().activePath)}” without saving?`,
      message: "Margin couldn't save your latest changes to it. If you leave it now, they'll be lost.",
      confirmLabel: "Leave without saving",
      cancelLabel: "Stay",
      danger: true,
      focusCancel: true,
    });
    return discard ? "discard" : "stay";
  };

  /**
   * Show the file in front in `next`, loading it unless it's already on
   * screen. The tabs change only once the file is ready, in the same step as
   * the text, so the two never disagree. Does nothing if another file is asked
   * for in the meantime, the open note can't be left, or the file can't be read.
   */
  const show = async (next: OpenTabs, jump?: Omit<Jump, "path">): Promise<void> => {
    const { backend, activePath } = get();
    const target = activeTabOf(next);
    if (!backend || !target) return;
    cancelShow();
    if (tabPath(target) === activePath) {
      set((s) => ({ ...next, ...(jump ? { jump: { ...jump, path: activePath }, jumpVersion: s.jumpVersion + 1 } : {}) }));
      persist();
      return;
    }
    const request = showRequest;
    pendingTabs = next;
    const left = await leaveNote();
    if (request !== showRequest) return;
    if (left === "stay") return cancelShow();
    // Saving the note can have renamed it, and moves can happen at any time, so
    // paths are read from the pending tabs, which follow them.
    const pendingPath = () => tabPath(activeTabOf(pendingTabs!)!);
    let content: string | null;
    try {
      // A PDF has no text to edit or save: the viewer loads the file itself.
      content = isPdf(pendingPath()) ? null : await backend.readNote(pendingPath());
    } catch (e) {
      if (request !== showRequest) return;
      const path = pendingPath();
      cancelShow();
      fail(`Could not open ${noteTitle(path)}`, e);
      // A tab whose file can't be opened closes, so it never blocks the way to the others.
      set((s) => ({ tabs: s.tabs.filter((t) => t.id === s.activeTab || tabPath(t) !== path) }));
      persist();
      return;
    }
    if (request !== showRequest) return;
    // More was typed while the file was being read: save that too, and start over.
    if (left === "saved" && latestDoc !== savedDoc) return show(pendingTabs, jump);

    const path = pendingPath();
    const shown = pendingTabs;
    pendingTabs = null;
    latestDoc = savedDoc = content;
    syncedTitle = content === null ? null : titleFromDoc(content);
    set((s) => ({
      ...shown,
      activePath: path,
      content,
      contentVersion: s.contentVersion + 1,
      dirty: false,
      saveState: "idle",
      jump: jump ? { ...jump, path } : null,
      renaming: s.renaming === path ? path : null,
      selectionWords: 0,
      // The editor fills these in for a note; a PDF has none.
      ...(content === null ? { headings: [], currentHeading: null, wordCount: 0 } : {}),
      recent: [path, ...s.recent.filter((p) => p !== path)].slice(0, RECENT_MAX),
    }));
    persist();
  };

  /** A file or folder moved: rewrite every remembered path that pointed into it. */
  const remapPaths = (from: string, to: string) => {
    const remap = (path: string) => remapPath(path, from, to);
    if (pendingTabs) pendingTabs = remapTabs(pendingTabs, from, to);
    moveNoteMemory(from, to);
    set((s) => {
      const viewStates: Record<string, ViewState> = {};
      for (const [p, v] of Object.entries(s.viewStates)) viewStates[remap(p)] = v;
      const expandedDirs: Record<string, boolean> = {};
      for (const [p, v] of Object.entries(s.expandedDirs)) expandedDirs[remap(p)] = v;
      return {
        ...remapTabs(s, from, to),
        activePath: s.activePath ? remap(s.activePath) : null,
        recent: s.recent.map(remap),
        viewStates,
        expandedDirs,
        jump: s.jump ? { ...s.jump, path: remap(s.jump.path) } : null,
      };
    });
    persist();
  };

  /**
   * `from` was renamed or moved to `to`: rewrite relative links in every note
   * so each leads where it did before (see relink.ts). Runs inside the move's
   * turn in the file-operation queue, so nothing else writes notes meanwhile;
   * only notes that mention what moved are read, which keeps that turn short.
   * The open note changes in the editor, keeping its caret and unsaved edits,
   * and outside its undo history (undoing it would only break the links
   * again). Never throws: notes that can't be updated are reported.
   */
  const relinkAfterMove = async (backend: VaultBackend, root: string, from: string, to: string) => {
    let nodes: FileNode[];
    let mentioning: Set<string>;
    try {
      nodes = allNodes(await backend.listTree(root, { includeAttachments: true }));
      // Only notes that name what moved can link into it, and the backend finds
      // those in one pass, so the rest of the vault isn't read.
      mentioning = new Set(await backend.notesContaining(root, linkNeedles(from)));
    } catch (e) {
      fail("Could not update links", e);
      return;
    }
    // Everything at `to` was at `from` before: a move never replaces a file.
    const before = (path: string) => remapPath(path, to, from);
    const existedBefore = new Set(nodes.map((n) => before(n.path)));
    const existed = (path: string) => existedBefore.has(path);
    const move = { from, to };
    const files = nodes.filter((n) => n.kind === "file").map((n) => n.path);
    const wiki = { root, before: files.map(before), after: files };
    let updated = 0;
    const failed: string[] = [];
    const relinkNote = async (path: string) => {
      const edits = (text: string) => relinkEdits(text, before(path), path, move, existed, wiki);
      const { activePath, editor } = get();
      if (path === activePath && (editor || latestDoc !== null)) {
        const text = editor ? editor.state.doc.toString() : latestDoc!;
        const changes = edits(text);
        if (!changes.length) return;
        if (editor) editor.dispatch({ changes, annotations: Transaction.addToHistory.of(false) });
        else get().updateContent(applyEdits(text, changes));
        updated++;
        return;
      }
      const text = await backend.readNote(path);
      const changes = edits(text);
      if (!changes.length) return;
      await backend.writeNote(path, applyEdits(text, changes));
      updated++;
    };
    // Notes that moved are checked for their own links, and the open note as
    // it is in the editor, which may not be saved yet.
    const needsCheck = (path: string) => mentioning.has(path) || isWithin(path, to) || path === get().activePath;
    await Promise.all(
      nodes
        .filter((n) => n.kind === "file" && isMarkdown(n.name) && needsCheck(n.path))
        .map((n) => relinkNote(n.path).catch(() => void failed.push(n.path))),
    );
    if (failed.length) {
      const which = failed.length === 1 ? `“${stripExtension(basename(failed[0]))}”` : `${failed.length} notes`;
      get().pushToast(`Could not update links in ${which}`, "error");
    }
    if (updated) get().pushToast(`Updated links in ${updated} ${updated === 1 ? "note" : "notes"}`);
  };

  /** A file or folder was deleted: forget it everywhere. */
  const forgetPaths = (path: string) => {
    const keep = (p: string) => !isWithin(p, path);
    if (pendingTabs) {
      const loading = activeTabOf(pendingTabs);
      if (loading && keep(tabPath(loading))) pendingTabs = forgetInTabs(pendingTabs, path);
      else cancelShow();
    }
    set((s) => ({
      ...forgetInTabs(s, path),
      recent: s.recent.filter(keep),
      viewStates: Object.fromEntries(Object.entries(s.viewStates).filter(([p]) => keep(p))),
    }));
    persist();
  };

  /** After a file rename, retitle the note if its heading matched the old name. */
  const retitle = async (path: string, oldStem: string, newStem: string) => {
    const { activePath, editor, backend } = get();
    if (!backend) return;
    const apply = (doc: string, c: { from: number; to: number; insert: string }) => doc.slice(0, c.from) + c.insert + doc.slice(c.to);
    if (path === activePath) {
      const doc = editor ? editor.state.doc.toString() : latestDoc;
      if (doc === null) return;
      const title = titleFromDoc(doc);
      if (title === null || fileNameFromTitle(title) !== oldStem) return;
      const change = replaceTitle(doc, newStem)!;
      syncedTitle = newStem;
      if (editor) editor.dispatch({ changes: change, userEvent: "input.rename" });
      else get().updateContent(apply(doc, change));
      return;
    }
    try {
      const content = await backend.readNote(path);
      const title = titleFromDoc(content);
      if (title === null || fileNameFromTitle(title) !== oldStem) return;
      await serially(() => backend.writeNote(path, apply(content, replaceTitle(content, newStem)!)));
    } catch (e) {
      fail("Could not update the note's title", e);
    }
  };

  /** Go to the nearest file in the tab's history, that way, that still exists. */
  const navigateHistory = async (delta: -1 | 1) => {
    const open = latestTabs();
    const tab = activeTabOf(open);
    if (!tab) return;
    const files = new Set(flattenFiles(get().tree).map((f) => f.path));
    for (let i = tab.index + delta; i >= 0 && i < tab.history.length; i += delta) {
      if (files.has(tab.history[i])) return show(goToHistory(open, i));
    }
  };

  return {
    backend: null,
    ready: false,
    vaultRoot: null,
    tree: [],
    ...NO_TABS,
    activePath: null,
    content: null,
    contentVersion: 0,
    dirty: false,
    saveState: "idle",
    ...initialSettings(settings),
    readingMode: false,
    pdfZoom: 1,
    pdfOutline: [],
    pdfPage: 1,
    pdfJump: null,
    tableMenu: null,
    sidebarFits: true,
    outlineFits: true,
    sidebarPeek: false,
    outlinePeek: false,
    paletteOpen: false,
    paletteSeed: "",
    paletteNewTab: false,
    paletteVersion: 0,
    settingsOpen: false,
    attachmentsOpen: false,
    headings: [],
    currentHeading: null,
    wordCount: 0,
    selectionWords: 0,
    toasts: [],
    confirmRequest: null,
    editor: null,
    renaming: null,
    jump: null,
    jumpVersion: 0,

    init() {
      // React StrictMode runs effects twice in development; start up only once.
      initPromise ??= (async () => {
        const backend = await getBackend();
        set({ backend });
        if (backend.kind === "memory") {
          await get().openVault((await backend.pickVault()) ?? undefined);
        } else if (settings.vaultRoot) {
          try {
            await get().openVault(settings.vaultRoot);
          } catch (e) {
            fail("Could not open the last vault", e);
          }
        }
        const files = flattenFiles(get().tree);
        // Drop remembered paths that no longer exist.
        const exists = new Set(files.map((f) => f.path));
        set((s) => ({
          recent: s.recent.filter((p) => exists.has(p)),
          viewStates: Object.fromEntries(Object.entries(s.viewStates).filter(([p]) => exists.has(p))),
        }));
        // Open the tabs from last time, or else a first note.
        const { lastNote } = settings;
        const reopen = [...new Set(lastNote ? [...settings.openTabs, lastNote] : settings.openTabs)].filter((p) => exists.has(p));
        const demo = backend.kind === "memory" ? files.find((f) => /Editor design notes/.test(f.name)) : undefined;
        const first = demo ?? files.find((f) => isMarkdown(f.name)) ?? files[0];
        const tabs = (reopen.length || !first ? reopen : [first.path]).map(newTab);
        await show({ tabs, activeTab: (tabs.find((t) => tabPath(t) === lastNote) ?? tabs[0])?.id ?? null });
        set({ ready: true });
      })();
      return initPromise;
    },

    async openVault(root) {
      const backend = get().backend ?? (await getBackend());
      let chosen = root ?? null;
      if (!chosen) chosen = await backend.pickVault();
      if (!chosen || (await leaveNote()) === "stay") return;
      unwatch?.();
      unwatch = null;
      const tree = await backend.listTree(chosen);
      // Expand top-level folders by default.
      const expandedDirs = { ...get().expandedDirs };
      for (const n of tree) if (n.kind === "dir" && expandedDirs[n.path] === undefined) expandedDirs[n.path] = true;
      const switching = get().vaultRoot !== null && get().vaultRoot !== chosen;
      clearNote();
      set({
        ...NO_TABS,
        vaultRoot: chosen,
        tree,
        expandedDirs,
        recentVaults: [chosen, ...get().recentVaults.filter((p) => p !== chosen)].slice(0, RECENT_VAULTS_MAX),
        ...(switching ? { recent: [], viewStates: {} } : {}),
      });
      try {
        unwatch = await backend.watch(chosen, onWatchEvent);
      } catch (e) {
        console.warn("watch failed", e);
      }
      persist();
    },

    async openRecentVault(root) {
      try {
        await get().openVault(root);
      } catch (e) {
        get().forgetVault(root);
        fail(`Could not open ${basename(root) || root}`, e);
      }
    },

    async createVault() {
      const backend = get().backend;
      if (!backend) return;
      try {
        const root = await backend.createVault();
        if (!root) return;
        await get().openVault(root);
        if (get().vaultRoot === root) await get().createNote();
      } catch (e) {
        fail("Could not create the vault", e);
      }
    },

    forgetVault(root) {
      set((s) => ({ recentVaults: s.recentVaults.filter((p) => p !== root) }));
      persist();
    },

    async closeVault() {
      if ((await leaveNote()) === "stay") return;
      unwatch?.();
      unwatch = null;
      clearNote();
      set({ ...NO_TABS, vaultRoot: null, tree: [] });
      persist();
    },

    async refreshTree() {
      const { backend, vaultRoot } = get();
      if (!backend || !vaultRoot) return;
      try {
        const tree = await backend.listTree(vaultRoot);
        set({ tree });
      } catch (e) {
        fail("Could not read the vault", e);
      }
    },

    openNote(path, opts = {}) {
      return show(openInTabs(latestTabs(), path, opts.newTab), opts.jump);
    },

    goBack() {
      return navigateHistory(-1);
    },

    goForward() {
      return navigateHistory(1);
    },

    selectTab(id) {
      return show({ ...latestTabs(), activeTab: id });
    },

    async closeTab(id) {
      const open = latestTabs();
      if (open.tabs.length > 1) await show(withoutTab(open, id));
    },

    async cycleTab(delta) {
      const next = neighbourTab(latestTabs(), delta);
      if (next) await get().selectTab(next.id);
    },

    moveTab(id, to) {
      if (pendingTabs) pendingTabs = moveTab(pendingTabs, id, to);
      set((s) => moveTab(s, id, to));
      persist();
    },

    updateContent(doc) {
      if (get().activePath === null) return;
      latestDoc = doc;
      const dirty = doc !== savedDoc;
      if (dirty !== get().dirty) set({ dirty });
      if (!dirty) return;
      if (get().titleSync) {
        if (titleTimer) clearTimeout(titleTimer);
        titleTimer = setTimeout(() => void get().syncTitle(), TITLE_SYNC_MS);
      }
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        saveTimer = null;
        void get().flushSave();
      }, SAVE_DELAY_MS);
    },

    flushSave() {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      // Which note and what text are read when the save's turn comes, after any rename before it.
      return serially(async () => {
        const { backend, activePath } = get();
        if (!backend || !activePath || latestDoc === null || latestDoc === savedDoc) return true;
        const doc = latestDoc;
        set({ saveState: "saving" });
        try {
          await backend.writeNote(activePath, doc);
          savedDoc = doc;
          // The watcher skips Margin's own writes, so keep "Last edited" order current here.
          set((s) => ({
            saveState: "saved",
            dirty: latestDoc !== savedDoc,
            content: doc,
            tree: s.sortBy === "modified" ? touchFile(s.tree, activePath, Date.now()) : s.tree,
          }));
          return true;
        } catch (e) {
          set({ saveState: "error" });
          fail(`Could not save ${noteTitle(activePath)}`, e);
          return false;
        }
      });
    },

    async finishPending() {
      // More can be typed while a save is under way, so go on until nothing is left.
      do {
        if (titleTimer) await get().syncTitle();
        if (!(await get().flushSave())) return false;
      } while (latestDoc !== savedDoc);
      return true;
    },

    async createNote(dir, name, { newTab: inNewTab } = {}) {
      const { backend, vaultRoot, activePath } = get();
      if (!backend || !vaultRoot) return null;
      const openDir = activePath ? dirname(activePath) : null;
      const target = dir ?? (openDir && isWithin(openDir, vaultRoot) ? openDir : vaultRoot);
      try {
        const clean = name?.trim().replace(/[\\/]/g, "-");
        const path = await backend.createNote(target, clean || "Untitled");
        // A new note is for writing in.
        set({ readingMode: false });
        await get().refreshTree();
        if (target !== vaultRoot) set((s) => ({ expandedDirs: { ...s.expandedDirs, [target]: true } }));
        if (!clean && get().titleSync) {
          // Open with the placeholder title selected: typing names the note.
          await get().openNote(path, { newTab: inNewTab, jump: { line: 1, query: noteTitle(path), flash: false } });
        } else {
          await get().openNote(path, { newTab: inNewTab });
          if (!clean) set({ renaming: path });
        }
        return path;
      } catch (e) {
        fail("Could not create a note", e);
        return null;
      }
    },

    async saveImages(files) {
      const { backend, vaultRoot, activePath } = get();
      if (!backend || !vaultRoot || !activePath) return [];
      const snippets: string[] = [];
      const now = new Date();
      for (const file of files) {
        if (!isImageFile(file)) continue;
        if (file.size > MAX_ATTACHMENT_BYTES) {
          get().pushToast(`${file.name || "That image"} is too large to add (over ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB).`, "error");
          continue;
        }
        try {
          const data = new Uint8Array(await file.arrayBuffer());
          const saved = await backend.saveAttachment(joinPath(vaultRoot, ATTACHMENTS_DIR), attachmentName(file, now), data);
          snippets.push(imageMarkdown(relativePath(dirname(activePath), saved), basename(saved)));
        } catch (e) {
          fail("Could not add the image", e);
        }
      }
      return snippets;
    },

    async createFolder(dir) {
      const { backend, vaultRoot } = get();
      if (!backend || !vaultRoot) return null;
      try {
        const parent = dir ?? vaultRoot;
        const path = await backend.createFolder(parent, "New folder");
        await get().refreshTree();
        set((s) => ({ expandedDirs: { ...s.expandedDirs, [parent]: true, [path]: true }, renaming: path }));
        persist();
        return path;
      } catch (e) {
        fail("Could not create a folder", e);
        return null;
      }
    },

    async renamePath(path, newName, opts = {}) {
      const { backend, vaultRoot, activePath } = get();
      if (!backend || !vaultRoot) return;
      const clean = newName.trim().replace(/[\\/]/g, "");
      if (!clean) {
        set({ renaming: null });
        return;
      }
      // A note or PDF keeps its kind of file when renamed without an extension.
      const isNote = isMarkdown(basename(path));
      const pdf = isPdf(basename(path));
      const finalName = isNote && !isMarkdown(clean) ? `${clean}.md` : pdf && !isPdf(clean) ? `${clean}.pdf` : clean;
      const to = joinPath(dirname(path), finalName);
      if (to === path) {
        set({ renaming: null });
        return;
      }
      try {
        if (activePath && isWithin(activePath, path)) await get().flushSave();
        await serially(async () => {
          await backend.renamePath(path, to);
          remapPaths(path, to);
          await relinkAfterMove(backend, vaultRoot, path, to);
        });
        await get().refreshTree();
        set({ renaming: null });
        if (isNote && get().titleSync && opts.updateHeading !== false) {
          await retitle(to, stripExtension(basename(path)), stripExtension(basename(to)));
        }
      } catch (e) {
        set({ renaming: null });
        fail("Could not rename", e);
      }
    },

    async syncTitle() {
      if (titleTimer) {
        clearTimeout(titleTimer);
        titleTimer = null;
      }
      const { activePath, titleSync, backend } = get();
      if (!titleSync || !activePath || !backend || latestDoc === null) return;
      const title = titleFromDoc(latestDoc);
      // No heading, or an empty one while the user retypes it: keep the current name.
      if (title === null || fileNameFromTitle(title) === "" || title === syncedTitle) return;
      const stem = stripExtension(basename(activePath));
      // Only follow the title if the name already did; a deliberately different name stays.
      const wasInSync = isPlaceholderName(stem) || (syncedTitle !== null && fileNameFromTitle(syncedTitle) === stem);
      syncedTitle = title;
      if (!wasInSync) return;
      const wanted = fileNameFromTitle(title);
      if (wanted === stem) return;
      const dir = dirname(activePath);
      const taken = new Set(
        flattenFiles(get().tree)
          .filter((f) => dirname(f.path) === dir && f.path !== activePath)
          .map((f) => stripExtension(f.name).toLowerCase()),
      );
      let name = wanted;
      for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${wanted} ${i}`;
      if (name !== stem) await get().renamePath(activePath, name, { updateHeading: false });
    },

    async movePath(from, toDir) {
      const { backend, vaultRoot, activePath } = get();
      if (!backend || !vaultRoot) return;
      const to = joinPath(toDir, basename(from));
      if (to === from || dirname(from) === toDir) return;
      if (isWithin(toDir, from)) {
        get().pushToast("A folder can't be moved into itself.", "error");
        return;
      }
      try {
        if (activePath && isWithin(activePath, from)) await get().flushSave();
        await serially(async () => {
          await backend.renamePath(from, to);
          remapPaths(from, to);
          await relinkAfterMove(backend, vaultRoot, from, to);
        });
        set((s) => ({ expandedDirs: { ...s.expandedDirs, [toDir]: true } }));
        await get().refreshTree();
        persist();
      } catch (e) {
        fail(`Could not move ${stripExtension(basename(from))}`, e);
      }
    },

    async deletePath(path) {
      const { backend, activePath } = get();
      if (!backend) return;
      /** The open note is what's deleted, or inside it. */
      const closing = activePath !== null && isWithin(activePath, path);
      /** Whether the user has left the gap alone, rather than opening something else while the delete ran. */
      const nothingOpened = () => get().activePath === null && pendingTabs === null;
      if (closing) {
        // Save it first, so a delete that fails can reopen it as it was.
        await get().flushSave();
        // Then close it, so nothing saves it back while it's being deleted.
        clearNote();
      }
      try {
        await serially(() => backend.deletePath(path));
      } catch (e) {
        failDelete(path, e);
        if (closing && nothingOpened()) await show(openTabs());
        return;
      }
      forgetPaths(path);
      await get().refreshTree();
      const name = stripExtension(basename(path));
      get().pushToast(backend.kind === "tauri" ? `Moved “${name}” to the trash` : `Deleted “${name}”`);
      if (!closing || !nothingOpened()) return;
      // Its tab has closed, or gone back to the note before; failing that, land on the most recent one that still exists.
      const exists = new Set(flattenFiles(get().tree).map((f) => f.path));
      const front = activeTabOf(get());
      const next = front && exists.has(tabPath(front)) ? tabPath(front) : get().recent.find((p) => exists.has(p));
      if (next) return show(openInTabs(openTabs(), next));
      set(NO_TABS);
      persist();
    },

    async revealPath(path) {
      const { backend } = get();
      if (!backend?.revealPath) return;
      try {
        await backend.revealPath(path);
      } catch (e) {
        fail("Could not show the file", e);
      }
    },

    async openOutside(url) {
      const { backend } = get();
      if (!backend) return;
      try {
        await backend.openExternal(url);
      } catch {
        const chars = [...url];
        const shown = chars.length > 80 ? `${chars.slice(0, 79).join("")}…` : url;
        get().pushToast(`Could not open “${shown}”. Margin opens web pages, email addresses and notes in this vault.`, "error");
      }
    },

    async copyPath(path) {
      try {
        await navigator.clipboard.writeText(path);
        get().pushToast("Copied path");
      } catch (e) {
        fail("Could not copy the path", e);
      }
    },

    async syncFromDisk() {
      const { backend, activePath } = get();
      if (!backend || !activePath) return;
      // A PDF changed by another app: the viewer reloads it.
      if (isPdf(activePath)) {
        set((s) => ({ contentVersion: s.contentVersion + 1 }));
        return;
      }
      let content: string;
      try {
        content = await backend.readNote(activePath);
      } catch {
        // Gone (moved or deleted elsewhere): the tree refresh shows that.
        return;
      }
      // Another note was opened (or this one renamed) while reading: this text
      // is not the open note's, and must never replace it.
      if (get().activePath !== activePath) return;
      // Margin's own save, reported back by the watcher (often after more typing).
      if (content === savedDoc || content === latestDoc) return;
      // Another program changed it. Unsaved edits win and go over the file.
      if (get().dirty) {
        await get().flushSave();
        return;
      }
      latestDoc = content;
      savedDoc = content;
      syncedTitle = titleFromDoc(content);
      set((s) => ({ content, contentVersion: s.contentVersion + 1, dirty: false }));
    },

    setTheme(theme) {
      set({ theme });
      persist();
    },

    cycleTheme() {
      const order: ThemePref[] = ["system", "light", "dark"];
      const next = order[(order.indexOf(get().theme) + 1) % order.length];
      get().setTheme(next);
    },

    toggleSidebar() {
      // In a window too small for the sidebar, toggle it as an overlay instead
      // of changing the saved preference.
      if (!get().sidebarFits) {
        set((s) => ({ sidebarPeek: !s.sidebarPeek, outlinePeek: false }));
        return;
      }
      set((s) => ({ sidebarOpen: !s.sidebarOpen, sidebarPeek: false }));
      persist();
    },

    toggleOutline() {
      if (!get().outlineFits) {
        set((s) => ({ outlinePeek: !s.outlinePeek, sidebarPeek: false }));
        return;
      }
      set((s) => ({ outlineOpen: !s.outlineOpen, outlinePeek: false }));
      persist();
    },

    setFits(sidebarFits, outlineFits) {
      const s = get();
      if (s.sidebarFits === sidebarFits && s.outlineFits === outlineFits) return;
      set({
        sidebarFits,
        outlineFits,
        // An overlay is only needed while the panel doesn't fit.
        sidebarPeek: sidebarFits ? false : s.sidebarPeek,
        outlinePeek: outlineFits ? false : s.outlinePeek,
      });
    },

    closePeeks() {
      if (get().sidebarPeek || get().outlinePeek) set({ sidebarPeek: false, outlinePeek: false });
    },

    setSidebarWidth(width) {
      set({ sidebarWidth: clamp(Math.round(width), SIDEBAR_WIDTH_MIN, SIDEBAR_WIDTH_MAX) });
      persist();
    },

    setFontSize(size) {
      set({ fontSize: clamp(Math.round(size), FONT_SIZE_MIN, FONT_SIZE_MAX) });
      persist();
    },

    bumpFontSize(delta) {
      get().setFontSize(get().fontSize + delta);
    },

    setLineWidth(lineWidth) {
      set({ lineWidth });
      persist();
    },

    setFontFamily(fontFamily) {
      set({ fontFamily });
      persist();
    },

    setFullWidth(fullWidth) {
      set({ fullWidth });
      persist();
    },

    setSmoothCaret(smoothCaret) {
      set({ smoothCaret });
      persist();
    },

    setSmartTypography(smartTypography) {
      set({ smartTypography });
      persist();
    },

    setSortBy(sortBy) {
      set({ sortBy });
      persist();
    },

    setReadingMode(readingMode) {
      set({ readingMode });
    },

    goToPdfPage(page) {
      set((s) => ({ pdfJump: { page, seq: (s.pdfJump?.seq ?? 0) + 1 } }));
    },

    zoomPdf(direction) {
      const steps = PDF_ZOOM_STEPS;
      const current = get().pdfZoom;
      const next =
        direction === 0
          ? 1
          : direction > 0
            ? (steps.find((z) => z > current + 0.001) ?? steps[steps.length - 1])
            : ([...steps].reverse().find((z) => z < current - 0.001) ?? steps[0]);
      set({ pdfZoom: next });
    },

    setTitleSync(titleSync) {
      set({ titleSync });
      persist();
    },

    setFocusMode(focusMode) {
      set({ focusMode });
      persist();
    },

    setTypewriter(typewriter) {
      set({ typewriter });
      persist();
    },

    openPalette(seed = "", { newTab: inNewTab = false } = {}) {
      set((s) => ({ paletteOpen: true, paletteSeed: seed, paletteNewTab: inNewTab, paletteVersion: s.paletteVersion + 1, settingsOpen: false }));
    },

    closePalette() {
      set({ paletteOpen: false });
    },

    setSettingsOpen(open) {
      set({ settingsOpen: open });
    },

    setAttachmentsOpen(open) {
      set(open ? { attachmentsOpen: true, paletteOpen: false, settingsOpen: false } : { attachmentsOpen: false });
    },

    async scanAttachments() {
      const { backend, vaultRoot } = get();
      if (!backend || !vaultRoot) return null;
      // The open note's latest text counts.
      await get().flushSave();
      // Notes the sidebar hides count too: an image only they use is still in use.
      const tree = await backend.listTree(vaultRoot, { includeAttachments: true });
      // A note that can't be read fails the whole scan rather than make its images look unused.
      const [images, notes] = await Promise.all([
        backend.listImages(vaultRoot),
        Promise.all(
          flattenFiles(tree)
            .filter((f) => isMarkdown(f.name))
            .map(async (f) => ({ path: f.path, text: await backend.readNote(f.path) })),
        ),
      ]);
      return { images, usage: imageUsage(vaultRoot, images, notes) };
    },

    async addPdfs(files, dir) {
      const { backend, vaultRoot, activePath } = get();
      if (!backend || !vaultRoot) return [];
      const openDir = activePath ? dirname(activePath) : null;
      const target = dir ?? (openDir && isWithin(openDir, vaultRoot) ? openDir : vaultRoot);
      const added: string[] = [];
      for (const file of files) {
        if (file.size > MAX_PDF_BYTES) {
          get().pushToast(`${file.name} is too large to add (over ${MAX_PDF_BYTES / 1024 / 1024} MB).`, "error");
          continue;
        }
        try {
          const data = new Uint8Array(await file.arrayBuffer());
          const name = isPdf(file.name) ? file.name : `${file.name || "Document"}.pdf`;
          // Never overwrites: a taken name becomes "Paper 2.pdf".
          added.push(await serially(() => backend.saveAttachment(target, name, data)));
        } catch (e) {
          fail(`Could not add ${file.name || "the PDF"}`, e);
        }
      }
      if (!added.length) return added;
      await get().refreshTree();
      if (target !== vaultRoot) set((s) => ({ expandedDirs: { ...s.expandedDirs, [target]: true } }));
      persist();
      get().pushToast(added.length === 1 ? `Added “${basename(added[0])}”` : `Added ${added.length} PDFs`);
      await get().openNote(added[added.length - 1]);
      return added;
    },

    async trashImages(paths) {
      const { backend } = get();
      if (!backend) return [];
      const moved: string[] = [];
      for (const path of paths) {
        try {
          await serially(() => backend.deletePath(path));
          moved.push(path);
        } catch (e) {
          failDelete(path, e);
        }
      }
      if (moved.length) {
        const what = moved.length === 1 ? `“${basename(moved[0])}”` : `${moved.length} images`;
        get().pushToast(backend.kind === "tauri" ? `Moved ${what} to the trash` : `Deleted ${what}`);
      }
      return moved;
    },

    setHeadings(headings) {
      set({ headings });
      const head = get().editor?.state.selection.main.head;
      if (head !== undefined) get().setCaret(head);
    },

    setCaret(head) {
      let current: number | null = null;
      for (const h of get().headings) if (h.pos <= head) current = h.pos;
      if (current !== get().currentHeading) set({ currentHeading: current });
    },

    setWordCount(count) {
      if (count !== get().wordCount) set({ wordCount: count });
    },

    setSelectionWords(count) {
      if (count !== get().selectionWords) set({ selectionWords: count });
    },

    toggleDir(path) {
      set((s) => ({ expandedDirs: { ...s.expandedDirs, [path]: !s.expandedDirs[path] } }));
      persist();
    },

    setEditor(view) {
      set({ editor: view });
    },

    setRenaming(path) {
      set({ renaming: path });
    },

    saveViewState(path, state) {
      set((s) => {
        const next = { ...s.viewStates };
        delete next[path];
        next[path] = state;
        const keys = Object.keys(next);
        for (const k of keys.slice(0, Math.max(0, keys.length - VIEW_STATES_MAX))) delete next[k];
        return { viewStates: next };
      });
      persist();
    },

    pushToast(message, kind = "info") {
      const id = ++toastSeq;
      set((s) => ({ toasts: [...s.toasts.filter((t) => t.message !== message), { id, message, kind }].slice(-4) }));
      setTimeout(() => get().dismissToast(id), TOAST_MS[kind]);
      return id;
    },

    dismissToast(id) {
      if (!get().toasts.some((t) => t.id === id && !t.leaving)) return;
      set((s) => ({ toasts: s.toasts.map((t) => (t.id === id ? { ...t, leaving: true } : t)) }));
      setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), TOAST_EXIT_MS);
    },

    askConfirm(request) {
      confirmResolver?.(false);
      set({ confirmRequest: request });
      return new Promise<boolean>((resolve) => {
        confirmResolver = resolve;
      });
    },

    resolveConfirm(ok) {
      const resolve = confirmResolver;
      confirmResolver = null;
      set({ confirmRequest: null });
      resolve?.(ok);
    },
  };
});

export function noteTitle(path: string | null): string {
  return path ? stripExtension(basename(path)) : "";
}

/** Path of a note relative to the vault root, split into crumbs. */
export function crumbsFor(vaultRoot: string | null, path: string | null): string[] {
  if (!vaultRoot || !path) return [];
  const rel = isWithin(path, vaultRoot) ? path.slice(vaultRoot.length) : path;
  return rel.split(/[\\/]/).filter(Boolean).map((p, i, arr) => (i === arr.length - 1 ? stripExtension(p) : p));
}

export function canGoBack(s: OpenTabs): boolean {
  const tab = activeTabOf(s);
  return !!tab && tab.index > 0;
}

export function canGoForward(s: OpenTabs): boolean {
  const tab = activeTabOf(s);
  return !!tab && tab.index < tab.history.length - 1;
}

/** Is the sidebar on screen, docked or as an overlay? */
export function sidebarVisible(s: Pick<AppState, "sidebarOpen" | "sidebarFits" | "sidebarPeek">): boolean {
  return (s.sidebarOpen && s.sidebarFits) || s.sidebarPeek;
}

export function outlineVisible(s: Pick<AppState, "outlineOpen" | "outlineFits" | "outlinePeek">): boolean {
  return (s.outlineOpen && s.outlineFits) || s.outlinePeek;
}

/** Narrowest editor area that panels may leave before they hide themselves. */
const MIN_EDITOR_WIDTH = 560;
/** Below this window width the sidebar becomes an overlay. */
const SIDEBAR_DOCK_MIN_WINDOW = 640;
const OUTLINE_WIDTH = 220;

/** Which panels fit beside the editor at a given window width. */
export function panelFits(windowWidth: number, sidebarOpen: boolean, sidebarWidth: number): { sidebarFits: boolean; outlineFits: boolean } {
  const sidebarFits = windowWidth >= SIDEBAR_DOCK_MIN_WINDOW;
  const sidebarSpace = sidebarOpen && sidebarFits ? sidebarWidth : 0;
  return { sidebarFits, outlineFits: windowWidth - sidebarSpace - OUTLINE_WIDTH >= MIN_EDITOR_WIDTH };
}
