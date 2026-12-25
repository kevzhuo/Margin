import { openSearchPanel } from "@codemirror/search";
import { basename, dirname, isPdf, isTauri, platform, stripExtension } from "../backend";
import { useStore, type FontFamily, type LineWidth, type ThemePref } from "./store";
import { SORT_LABELS, type SortBy } from "./treeSort";

export interface AppCommand {
  id: string;
  title: string;
  /** Extra words the palette matches on. */
  keywords?: string;
  /** Shortcut in "Mod+Shift+P" form; Mod is Cmd on macOS and Ctrl elsewhere, and Ctrl is Ctrl everywhere. */
  keys?: string;
  /** Handled by the window-level shortcut listener. */
  global?: boolean;
  enabled?: () => boolean;
  run: () => void | Promise<void>;
}

const isMac = () => platform() === "macos";

/** Keys matched by where they are: what they type changes with Shift or the layout. */
const CODE_FOR: Record<string, string> = {
  "\\": "Backslash",
  "=": "Equal",
  "-": "Minus",
  "[": "BracketLeft",
  "]": "BracketRight",
  ",": "Comma",
  "/": "Slash",
  ".": "Period",
  "0": "Digit0",
  Tab: "Tab", // on Linux, the webview gives Shift+Tab no name of its own
};

/** Whether a click or key press has Mod held, which opens things in a new tab. */
export function modPressed(e: Pick<MouseEvent, "metaKey" | "ctrlKey">): boolean {
  return isMac() ? e.metaKey : e.ctrlKey;
}

/** Does a keyboard event match a "Mod+Shift+P" style shortcut? */
export function matchesShortcut(e: KeyboardEvent, spec: string): boolean {
  const parts = spec.split("+");
  const key = parts.pop()!;
  const want = new Set(parts);
  const mac = isMac();
  if (e.metaKey !== (mac && want.has("Mod"))) return false;
  if (e.ctrlKey !== (want.has("Ctrl") || (!mac && want.has("Mod")))) return false;
  if (e.shiftKey !== want.has("Shift")) return false;
  if (e.altKey !== want.has("Alt")) return false;
  const code = CODE_FOR[key];
  if (code) return e.code === code || e.key === key;
  if (/^F\d+$/.test(key)) return e.key === key;
  return e.key.toLowerCase() === key.toLowerCase();
}

/** Human-readable shortcut: "⌘⇧P" on macOS, "Ctrl+Shift+P" elsewhere. */
export function formatShortcut(spec: string): string {
  const parts = spec.split("+");
  if (isMac()) {
    const sym: Record<string, string> = { Mod: "⌘", Shift: "⇧", Alt: "⌥", Ctrl: "⌃" };
    return parts.map((p) => sym[p] ?? (p.length === 1 ? p.toUpperCase() : p)).join("");
  }
  return parts.map((p) => (p === "Mod" ? "Ctrl" : p.length === 1 ? p.toUpperCase() : p)).join("+");
}

export async function confirmAndDelete(path: string, kind: "file" | "dir") {
  const s = useStore.getState();
  const name = kind === "file" ? stripExtension(basename(path)) : basename(path);
  const toTrash = s.backend?.kind === "tauri";
  const ok = await s.askConfirm({
    title: kind === "dir" ? `Delete the folder “${name}”?` : `Delete “${name}”?`,
    message:
      (kind === "dir" ? "Everything inside it will be deleted too. " : "") +
      (toTrash ? "You can restore it from the trash." : "This can't be undone."),
    confirmLabel: "Delete",
    danger: true,
  });
  if (ok) await useStore.getState().deletePath(path);
}

/** Close the desktop window. The open note is saved first (see App.tsx). */
export function closeWindow() {
  if (!isTauri()) return;
  void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow().close()).catch(() => {});
}

/** Start renaming the active note in the sidebar. */
function renameActive() {
  const s = useStore.getState();
  const path = s.activePath;
  if (!path) return;
  if (!s.sidebarOpen) s.toggleSidebar();
  // Make sure every ancestor folder is expanded so the row is visible.
  let dir = dirname(path);
  const expanded = { ...s.expandedDirs };
  while (dir && s.vaultRoot && dir.length > s.vaultRoot.length) {
    expanded[dir] = true;
    dir = dirname(dir);
  }
  useStore.setState({ expandedDirs: expanded });
  s.setRenaming(path);
}

const fileManager = () => (isMac() ? "Finder" : platform() === "windows" ? "Explorer" : "file manager");

export function appCommands(): AppCommand[] {
  const s = useStore.getState();
  const hasNote = () => !!useStore.getState().activePath;
  const pdfOpen = () => isPdf(useStore.getState().activePath ?? "");
  const hasVault = () => !!useStore.getState().vaultRoot;
  const hasTabs = () => useStore.getState().tabs.length > 1;
  const theme = (t: ThemePref, label: string): AppCommand => ({
    id: `theme.${t}`,
    title: `Theme: ${label}`,
    keywords: "appearance dark light mode color",
    run: () => useStore.getState().setTheme(t),
  });
  const width = (w: LineWidth, label: string): AppCommand => ({
    id: `width.${w}`,
    title: `Line width: ${label}`,
    keywords: "measure column page",
    run: () => useStore.getState().setLineWidth(w),
  });
  const font = (f: FontFamily, label: string): AppCommand => ({
    id: `font.${f}`,
    title: `Font: ${label}`,
    keywords: "typeface typography",
    run: () => useStore.getState().setFontFamily(f),
  });

  const sort = (by: SortBy): AppCommand => ({
    id: `sort.${by}`,
    title: `Sort notes by ${SORT_LABELS[by].toLowerCase()}`,
    keywords: "order files list date modified recent newest",
    enabled: hasVault,
    run: () => useStore.getState().setSortBy(by),
  });

  /** Move the tab in front one place along. */
  const reorder = (delta: -1 | 1, title: string): AppCommand => {
    const place = () => {
      const { tabs, activeTab } = useStore.getState();
      return tabs.findIndex((t) => t.id === activeTab) + delta;
    };
    return {
      id: delta < 0 ? "tab.moveLeft" : "tab.moveRight",
      title,
      keywords: "reorder order rearrange",
      enabled: () => hasTabs() && place() >= 0 && place() < useStore.getState().tabs.length,
      run: () => {
        const { activeTab, moveTab } = useStore.getState();
        if (activeTab !== null) moveTab(activeTab, place());
      },
    };
  };

  const commands: AppCommand[] = [
    { id: "note.new", title: "New note", keys: "Mod+N", global: true, enabled: hasVault, run: () => void useStore.getState().createNote() },
    { id: "tab.new", title: "New tab", keywords: "open note", keys: "Mod+T", global: true, enabled: hasVault, run: () => useStore.getState().openPalette("", { newTab: true }) },
    {
      // With nothing else open, the shortcut closes the window, as in a browser.
      id: "tab.close",
      title: hasTabs() ? "Close tab" : "Close window",
      keys: "Mod+W",
      global: true,
      enabled: () => hasTabs() || isTauri(),
      run: () => {
        const { activeTab, closeTab } = useStore.getState();
        if (hasTabs() && activeTab !== null) void closeTab(activeTab);
        else closeWindow();
      },
    },
    { id: "tab.next", title: "Next tab", keywords: "switch note", keys: "Ctrl+Tab", global: true, enabled: hasTabs, run: () => void useStore.getState().cycleTab(1) },
    { id: "tab.previous", title: "Previous tab", keywords: "switch note", keys: "Ctrl+Shift+Tab", global: true, enabled: hasTabs, run: () => void useStore.getState().cycleTab(-1) },
    reorder(-1, "Move tab left"),
    reorder(1, "Move tab right"),
    { id: "folder.new", title: "New folder", keys: "Mod+Shift+N", global: true, enabled: hasVault, run: () => void useStore.getState().createFolder() },
    { id: "palette.open", title: "Go to note…", keywords: "quick open switcher search find", keys: "Mod+P", global: true, run: () => useStore.getState().openPalette("") },
    { id: "palette.openAlt", title: "Go to note…", keys: "Mod+O", global: true, run: () => useStore.getState().openPalette("") },
    { id: "palette.commands", title: "Show all commands", keywords: "palette actions", keys: "Mod+Shift+P", global: true, run: () => useStore.getState().openPalette(">") },
    { id: "search.vault", title: "Search all notes", keywords: "find text content grep", keys: "Mod+Shift+F", global: true, run: () => useStore.getState().openPalette("") },
    {
      id: "search.note",
      title: "Find in note",
      keywords: "search replace",
      keys: "Mod+F",
      enabled: hasNote,
      run: () => {
        const view = useStore.getState().editor;
        if (view) openSearchPanel(view);
      },
    },
    { id: "nav.back", title: "Go back", keys: "Mod+[", global: true, run: () => void useStore.getState().goBack() },
    { id: "nav.forward", title: "Go forward", keys: "Mod+]", global: true, run: () => void useStore.getState().goForward() },
    { id: "note.rename", title: "Rename note", keys: "F2", global: true, enabled: hasNote, run: renameActive },
    {
      id: "note.delete",
      title: "Delete note",
      keywords: "remove trash",
      enabled: hasNote,
      run: () => {
        const p = useStore.getState().activePath;
        if (p) void confirmAndDelete(p, "file");
      },
    },
    {
      id: "note.copyPath",
      title: "Copy note path",
      keywords: "clipboard file location",
      enabled: hasNote,
      run: () => {
        const p = useStore.getState().activePath;
        if (p) void useStore.getState().copyPath(p);
      },
    },
    ...(s.backend?.revealPath
      ? [
          {
            id: "note.reveal",
            title: `Show note in ${fileManager()}`,
            keywords: "reveal finder explorer folder",
            enabled: hasNote,
            run: () => {
              const p = useStore.getState().activePath;
              if (p) void useStore.getState().revealPath(p);
            },
          } satisfies AppCommand,
        ]
      : []),
    { id: "view.sidebar", title: "Toggle sidebar", keys: "Mod+\\", global: true, run: () => useStore.getState().toggleSidebar() },
    { id: "view.outline", title: "Toggle outline", keys: "Mod+Shift+\\", global: true, run: () => useStore.getState().toggleOutline() },
    {
      id: "view.reading",
      title: s.readingMode ? "Turn off reading mode" : "Turn on reading mode",
      keywords: "read only preview review hide markdown syntax",
      keys: "Mod+Shift+E",
      global: true,
      enabled: () => hasNote() && !pdfOpen(),
      run: () => useStore.getState().setReadingMode(!useStore.getState().readingMode),
    },
    {
      id: "view.focus",
      title: s.focusMode ? "Turn off focus mode" : "Turn on focus mode",
      keywords: "dim distraction free zen",
      keys: "F8",
      global: true,
      run: () => useStore.getState().setFocusMode(!useStore.getState().focusMode),
    },
    {
      id: "view.typewriter",
      title: s.typewriter ? "Turn off typewriter mode" : "Turn on typewriter mode",
      keywords: "center caret scroll",
      keys: "F9",
      global: true,
      run: () => useStore.getState().setTypewriter(!useStore.getState().typewriter),
    },
    {
      id: "view.fullWidth",
      title: s.fullWidth ? "Use page margins" : "Use full width",
      keywords: "full width margins layout page column wide",
      run: () => useStore.getState().setFullWidth(!useStore.getState().fullWidth),
    },
    {
      id: "editor.smoothCaret",
      title: s.smoothCaret ? "Turn off smooth caret" : "Turn on smooth caret",
      keywords: "cursor animation glide",
      run: () => useStore.getState().setSmoothCaret(!useStore.getState().smoothCaret),
    },
    {
      id: "editor.smartTypography",
      title: s.smartTypography ? "Turn off smart quotes and dashes" : "Turn on smart quotes and dashes",
      keywords: "typography curly quotes em dash ellipsis punctuation autocorrect",
      run: () => useStore.getState().setSmartTypography(!useStore.getState().smartTypography),
    },
    // With a PDF open, the text size shortcuts zoom the PDF instead.
    {
      id: "text.bigger",
      title: "Increase text size",
      keywords: "zoom in font larger pdf",
      keys: "Mod+=",
      global: true,
      run: () => (pdfOpen() ? useStore.getState().zoomPdf(1) : useStore.getState().bumpFontSize(1)),
    },
    {
      id: "text.smaller",
      title: "Decrease text size",
      keywords: "zoom out font smaller pdf",
      keys: "Mod+-",
      global: true,
      run: () => (pdfOpen() ? useStore.getState().zoomPdf(-1) : useStore.getState().bumpFontSize(-1)),
    },
    {
      id: "text.reset",
      title: "Reset text size",
      keywords: "zoom actual size font fit pdf",
      run: () => (pdfOpen() ? useStore.getState().zoomPdf(0) : useStore.getState().setFontSize(16)),
    },
    width("narrow", "Narrow"),
    width("medium", "Medium"),
    width("wide", "Wide"),
    sort("name"),
    sort("modified"),
    sort("created"),
    font("sans", "Sans serif"),
    font("serif", "Serif"),
    font("mono", "Monospace"),
    theme("system", "Match system"),
    theme("light", "Light"),
    theme("dark", "Dark"),
    {
      id: "attachments.open",
      title: "Manage attachments…",
      keywords: "images pictures photos unused clean up delete files media",
      enabled: hasVault,
      run: () => useStore.getState().setAttachmentsOpen(true),
    },
    { id: "settings.open", title: "Open settings", keywords: "preferences appearance", keys: "Mod+,", global: true, run: () => useStore.getState().setSettingsOpen(true) },
  ];
  if (s.backend?.kind === "tauri") {
    commands.push({ id: "vault.open", title: "Open another vault…", keywords: "folder switch", run: () => void useStore.getState().openVault() });
  }
  return commands;
}

/** Commands shown in the palette: one per id, the alternates dropped. */
export function paletteCommands(): AppCommand[] {
  return appCommands().filter((c) => c.id !== "palette.openAlt" && c.id !== "palette.commands" && (c.enabled?.() ?? true));
}
