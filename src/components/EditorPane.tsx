import { useEffect, useLayoutEffect, useRef } from "react";
import { EditorSelection } from "@codemirror/state";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { createEditor, createEditorState, type CreateEditorOptions } from "../editor/createEditor";
import { countWords, extractHeadings } from "../editor/outline";
import { scrollToPos } from "../editor/scroll";
import { flash } from "../editor/flash";
import { recallNote, rememberNote } from "../editor/noteMemory";
import { setReadingMode } from "../editor/readingMode";
import { findMatch, flattenFiles, linkedPath, slugify, type FileNode } from "../backend";
import { resolveWikiLink, splitTarget } from "../editor/wikiLinks";
import { useStore, type Jump } from "../state/store";
import { formatShortcut, modPressed } from "../state/appCommands";

const MAX_SELECTION_COUNT = 200_000;
const TYPING_IDLE_MS = 1200;
let typingTimer: ReturnType<typeof setTimeout> | null = null;

/** While the user types, the status bar steps aside so it never covers text. */
function markTyping() {
  const root = document.documentElement;
  root.classList.add("is-typing");
  if (typingTimer) clearTimeout(typingTimer);
  typingTimer = setTimeout(() => root.classList.remove("is-typing"), TYPING_IDLE_MS);
}

/** Outline and word count trail typing by a moment; neither needs every keystroke. */
const DERIVED_DELAY_MS = 180;
let derivedTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleDerived(view: EditorView) {
  if (derivedTimer) clearTimeout(derivedTimer);
  derivedTimer = setTimeout(() => {
    derivedTimer = null;
    const s = useStore.getState();
    s.setHeadings(extractHeadings(view.state));
    s.setWordCount(countWords(view.state.doc));
  }, DERIVED_DELAY_MS);
}

function onUpdate(update: ViewUpdate) {
  const s = useStore.getState();
  // Also when the parser gets further: a note too long to parse at once
  // fills in its later headings as parsing catches up.
  if (update.docChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) scheduleDerived(update.view);
  if (update.selectionSet || update.docChanged) {
    const sel = update.state.selection.main;
    s.setCaret(sel.head);
    s.setSelectionWords(sel.empty || sel.to - sel.from > MAX_SELECTION_COUNT ? 0 : countWords(update.state.doc.slice(sel.from, sel.to)));
  }
}

/** A link's `%`-escapes decoded, or the text as written when it has a stray `%`. */
function decodeLink(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Follow a link clicked in the editor: in-note anchors, other notes (in a new tab with ⌘ or Ctrl held), or the browser. */
function openLink(href: string, event: MouseEvent) {
  const s = useStore.getState();
  const raw = href.trim();
  const current = s.activePath;
  if (raw.startsWith("#")) {
    if (current) void s.openNote(current, { jump: { heading: decodeLink(raw.slice(1)) } });
    return;
  }
  const target = current ? linkedPath(current, raw, s.vaultRoot) : null;
  if (target === null) {
    void s.openOutside(raw);
    return;
  }
  const anchor = raw.includes("#") ? decodeLink(raw.slice(raw.indexOf("#") + 1)) : "";
  const files = flattenFiles(s.tree).map((f) => f.path);
  const candidates = /\.(md|markdown)$/i.test(target) ? [target] : [target, `${target}.md`];
  const found =
    candidates.map((c) => files.find((f) => f === c)).find(Boolean) ??
    candidates.map((c) => files.find((f) => f.toLowerCase() === c.toLowerCase())).find(Boolean);
  if (found) {
    void s.openNote(found, { newTab: modPressed(event), jump: anchor ? { heading: anchor } : undefined });
  } else {
    s.pushToast(`No note found at “${raw}”`, "error");
  }
}

/** Every file in the vault, as one array per tree so wiki-link lookups can reuse their index. */
let filesOf: { tree: FileNode[]; paths: string[] } | null = null;
function vaultFiles(): string[] {
  const { tree } = useStore.getState();
  if (filesOf?.tree !== tree) filesOf = { tree, paths: flattenFiles(tree).map((f) => f.path) };
  return filesOf.paths;
}

function wikiLinkExists(note: string): boolean {
  return resolveWikiLink(note, vaultFiles(), useStore.getState().activePath) !== null;
}

/** Follow a wiki link: open the note it names (in a new tab with ⌘ or Ctrl held), or offer to create it. */
async function openWikiLink(target: string, event: MouseEvent) {
  const s = useStore.getState();
  const { note, heading } = splitTarget(target);
  const jump = heading ? { heading } : undefined;
  if (!note) {
    if (s.activePath && jump) void s.openNote(s.activePath, { jump });
    return;
  }
  const newTab = modPressed(event);
  const found = resolveWikiLink(note, vaultFiles(), s.activePath);
  if (found) {
    void s.openNote(found, { newTab, jump });
    return;
  }
  const name = note.split(/[\\/]/).pop()!.trim();
  const ok = await s.askConfirm({ title: `Create “${name}”?`, message: "No note has this name yet. Margin can make one beside this note.", confirmLabel: "Create note" });
  if (ok) await useStore.getState().createNote(undefined, name, { newTab });
}

function applyJump(view: EditorView, jump: Jump, smooth: boolean, highlight = true) {
  const doc = view.state.doc;
  let anchor = Math.min(jump.pos ?? 0, doc.length);
  let head = anchor;
  if (jump.heading) {
    const want = slugify(jump.heading);
    const heading = extractHeadings(view.state).find((h) => slugify(h.text) === want || h.text.toLowerCase() === jump.heading!.toLowerCase());
    if (heading) anchor = head = heading.pos;
  }
  if (jump.line) {
    const line = doc.line(Math.min(Math.max(1, jump.line), doc.lines));
    anchor = head = line.from;
    const m = jump.query ? findMatch(line.text, jump.query) : null;
    if (m) {
      anchor = line.from + m[0];
      head = line.from + m[1];
    }
  }
  view.dispatch({ selection: EditorSelection.single(anchor, head) });
  view.focus();
  scrollToPos(view, head, { align: "center", smooth });
  if (highlight) flash(view, Math.min(anchor, head), Math.max(anchor, head));
}

/**
 * CodeMirror measures and scrolls in the next frame; have it do so now. Reading
 * a position does that. Without it, a note passed over quickly while cycling
 * through tabs would be remembered at the top, before its scroll was applied.
 */
function settleLayout(view: EditorView) {
  view.lineBlockAtHeight(0);
}

export function EditorPane() {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const shownPath = useRef<string | null>(null);
  const shownVersion = useRef(-1);
  const shownTab = useRef<number | null>(null);
  /** The jump the shown document opened with, kept in case the editor is rebuilt. */
  const loadedJump = useRef<Jump | null>(null);
  const activePath = useStore((s) => s.activePath);
  const contentVersion = useStore((s) => s.contentVersion);
  const jumpVersion = useStore((s) => s.jumpVersion);
  const backend = useStore((s) => s.backend);
  const fontSize = useStore((s) => s.fontSize);
  const fontFamily = useStore((s) => s.fontFamily);
  const lineWidth = useStore((s) => s.lineWidth);
  const typewriterOn = useStore((s) => s.typewriter);
  const readingMode = useStore((s) => s.readingMode);

  const options = (): Omit<CreateEditorOptions, "parent" | "doc"> => ({
    preview: {
      resolveImage: (src) => {
        const { backend: b, activePath: p } = useStore.getState();
        return b && p ? b.resolveAsset(p, src) : src;
      },
    },
    onDocChanged: (doc, update) => {
      useStore.getState().updateContent(doc);
      if (update.transactions.some((tr) => tr.isUserEvent("input") || tr.isUserEvent("delete"))) markTyping();
    },
    onUpdate,
    onOpenLink: openLink,
    onOpenWikiLink: (target, event) => void openWikiLink(target, event),
    wikiLinkExists,
    onImages: (files) => useStore.getState().saveImages(files),
    onNavigate: (direction) => {
      const s = useStore.getState();
      void (direction < 0 ? s.goBack() : s.goForward());
      return true;
    },
    typewriter: () => useStore.getState().typewriter,
    smartTypography: () => useStore.getState().smartTypography,
    readingMode: () => useStore.getState().readingMode,
    onTableMenu: (request) => useStore.setState({ tableMenu: request }),
  });

  const rememberView = (path: string | null) => {
    const view = viewRef.current;
    if (!view || !path) return;
    settleLayout(view);
    rememberNote(path, view);
    const sel = view.state.selection.main;
    useStore.getState().saveViewState(path, { anchor: sel.anchor, head: sel.head, scrollTop: Math.round(view.scrollDOM.scrollTop) });
  };

  // A layout effect, so its clean-up runs while the editor is still on the page and knows where it's scrolled to.
  useLayoutEffect(() => {
    if (!hostRef.current || viewRef.current) return;
    const view = createEditor({ parent: hostRef.current, doc: "", ...options() });
    viewRef.current = view;
    useStore.getState().setEditor(view);
    // A hairline appears under the top bar once the note is scrolled.
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        document.documentElement.classList.toggle("editor-scrolled", view.scrollDOM.scrollTop > 2);
      });
    };
    view.scrollDOM.addEventListener("scroll", onScroll, { passive: true });
    const save = () => rememberView(shownPath.current);
    const onHide = () => document.visibilityState === "hidden" && save();
    window.addEventListener("beforeunload", save);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      save();
      view.scrollDOM.removeEventListener("scroll", onScroll);
      document.documentElement.classList.remove("editor-scrolled");
      window.removeEventListener("beforeunload", save);
      document.removeEventListener("visibilitychange", onHide);
      view.destroy();
      viewRef.current = null;
      useStore.getState().setEditor(null);
      // A new editor (React mounts twice in development) loads the note afresh.
      shownPath.current = null;
      shownVersion.current = -1;
    };
    // The editor is created once; options read the store lazily.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load a new document whenever the active note (or its on-disk content) changes.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const s = useStore.getState();
    const previous = shownPath.current;
    // A rename or move changes the path but not the document (contentVersion only
    // moves on loads). Keep the editor, its caret and its undo history as they are.
    if (previous && activePath && previous !== activePath && contentVersion === shownVersion.current) {
      shownPath.current = activePath;
      return;
    }
    shownVersion.current = contentVersion;
    const switching = previous !== activePath;
    const before = view.state.selection.main;
    const beforeScroll = view.scrollDOM.scrollTop;
    if (switching) rememberView(previous);
    const content = s.content ?? "";
    const memory = switching && activePath ? recallNote(activePath, content) : null;

    view.setState(createEditorState(content, options(), memory?.undo));
    shownPath.current = activePath;
    const sameTab = shownTab.current === null || shownTab.current === s.activeTab;
    shownTab.current = s.activeTab;
    s.setHeadings(extractHeadings(view.state));
    s.setWordCount(countWords(view.state.doc));
    s.setSelectionWords(0);
    if (!activePath) return;

    const len = view.state.doc.length;
    // A rebuilt editor re-applies the jump its note opened with (the store's copy is spent).
    const jump = (s.jump && s.jump.path === activePath ? s.jump : null) ?? (previous === null && loadedJump.current?.path === activePath ? loadedJump.current : null);
    loadedJump.current = jump;
    if (jump) {
      useStore.setState({ jump: null });
      applyJump(view, jump, false, jump.flash !== false);
    } else if (!switching) {
      // Reloaded from disk: keep the caret and scroll where they were.
      view.dispatch({ selection: EditorSelection.single(Math.min(before.anchor, len), Math.min(before.head, len)) });
      settleLayout(view);
      view.scrollDOM.scrollTop = beforeScroll;
    } else {
      const saved = s.viewStates[activePath];
      if (saved) {
        view.dispatch({ selection: EditorSelection.single(Math.min(saved.anchor, len), Math.min(saved.head, len)), effects: memory?.scroll });
        settleLayout(view);
        if (!memory) view.scrollDOM.scrollTop = saved.scrollTop;
      }
      view.focus();
    }

    // A note opened in place fades in; going to another tab is instant.
    if (switching && sameTab && hostRef.current) {
      const host = hostRef.current;
      host.classList.remove("note-enter");
      void host.offsetWidth; // restart the animation
      host.classList.add("note-enter");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePath, contentVersion]);

  // Jumps within the note that is already open (search hits, heading links).
  useEffect(() => {
    const view = viewRef.current;
    const jump = useStore.getState().jump;
    if (!view || !jump || jump.path !== shownPath.current) return;
    useStore.setState({ jump: null });
    applyJump(view, jump, true, jump.flash !== false);
  }, [jumpVersion]);

  // Reading mode: no editing, so nothing reveals its Markdown. Leaving it puts the caret back.
  const enteredReading = useRef(false);
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (view.state.facet(EditorView.editable) === !readingMode) return;
    setReadingMode(view, readingMode);
    if (readingMode) {
      enteredReading.current = true;
      view.contentDOM.blur();
    } else if (enteredReading.current) {
      view.focus();
    }
  }, [readingMode]);

  // Typing while reading does nothing, so say why (at most every few seconds).
  useEffect(() => {
    if (!readingMode) return;
    let last = 0;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1 || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.closest("input, textarea, select, [contenteditable='true']") || target.closest("[role='dialog'], [role='menu']"))) return;
      if (Date.now() - last < 4000) return;
      last = Date.now();
      useStore.getState().pushToast(`Reading mode is on. Press ${formatShortcut("Mod+Shift+E")} to edit.`);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [readingMode]);

  // Text size, font, and measure change line heights: let CodeMirror re-measure.
  useEffect(() => {
    viewRef.current?.requestMeasure();
  }, [fontSize, fontFamily, lineWidth, typewriterOn]);

  // Turning typewriter mode on centers the caret right away.
  useEffect(() => {
    const view = viewRef.current;
    if (typewriterOn && view) scrollToPos(view, view.state.selection.main.head, { align: "center", smooth: true });
  }, [typewriterOn]);

  return (
    <div className="editor-pane">
      <div
        ref={hostRef}
        className="editor-host"
        data-backend={backend?.kind ?? ""}
        onAnimationEnd={(e) => {
          if (e.animationName === "note-enter") e.currentTarget.classList.remove("note-enter");
        }}
      />
    </div>
  );
}
