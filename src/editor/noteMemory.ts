import { historyField } from "@codemirror/commands";
import type { StateEffect } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { remapPath } from "../backend/types";

/**
 * What the editor remembers about notes it showed earlier in this session, so
 * switching back to one feels as if it had never closed: its undo history, and
 * exactly where it was scrolled to. Both only make sense for the very text
 * they came from, so they're used only while the note still reads the same.
 */
export interface NoteMemory {
  /** The value of CodeMirror's history field. */
  undo: unknown;
  /** Scrolls an editor showing the same text to the same place. */
  scroll: StateEffect<unknown>;
}

/** How many notes to remember; the ones left longest ago go first. */
export const NOTES_REMEMBERED = 30;

const memories = new Map<string, NoteMemory & { text: string }>();

/** Remember the note in the editor. Call it while the editor is still on the page, as it reads the scroll position. */
export function rememberNote(path: string, view: EditorView) {
  memories.delete(path);
  memories.set(path, { text: view.state.doc.toString(), undo: view.state.field(historyField), scroll: view.scrollSnapshot() });
  if (memories.size > NOTES_REMEMBERED) memories.delete(memories.keys().next().value!);
}

/** What's remembered about a note, unless its text has changed since. */
export function recallNote(path: string, text: string): NoteMemory | null {
  const memory = memories.get(path);
  return memory?.text === text ? memory : null;
}

/** A file or folder moved: what's remembered goes with it. */
export function moveNoteMemory(from: string, to: string) {
  const entries = [...memories];
  memories.clear();
  for (const [path, memory] of entries) memories.set(remapPath(path, from, to), memory);
}
