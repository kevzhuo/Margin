import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { createEditorState } from "./createEditor";
import { NOTES_REMEMBERED, moveNoteMemory, recallNote, rememberNote } from "./noteMemory";

const views: EditorView[] = [];
/** An editor showing `doc`, with whatever undo history is given. */
function editor(doc: string, history?: unknown) {
  const view = new EditorView({ state: createEditorState(doc, {}, history), parent: document.body });
  views.push(view);
  return view;
}
const type = (view: EditorView, insert: string) => view.dispatch({ changes: { from: view.state.doc.length, insert }, userEvent: "input.type" });

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

describe("note memory", () => {
  it("brings back a note's undo history", () => {
    const before = editor("one");
    type(before, " two");
    rememberNote("/v/A.md", before);
    const after = editor("one two", recallNote("/v/A.md", "one two")!.undo);
    expect(undo(after)).toBe(true);
    expect(after.state.doc.toString()).toBe("one");
    expect(undo(after)).toBe(false);
  });

  it("remembers nothing for a note whose text has changed, or one never shown", () => {
    rememberNote("/v/A.md", editor("one"));
    expect(recallNote("/v/A.md", "one, changed by another app")).toBeNull();
    expect(recallNote("/v/Never.md", "")).toBeNull();
  });

  it("follows a moved folder", () => {
    rememberNote("/v/old/A.md", editor("one"));
    moveNoteMemory("/v/old", "/v/new");
    expect(recallNote("/v/new/A.md", "one")).not.toBeNull();
    expect(recallNote("/v/old/A.md", "one")).toBeNull();
  });

  it("lets go of the notes left longest ago", () => {
    const view = editor("same");
    for (let i = 0; i <= NOTES_REMEMBERED; i++) {
      rememberNote(`/n${i}.md`, view);
      rememberNote("/kept.md", view);
    }
    expect(recallNote("/n0.md", "same")).toBeNull();
    expect(recallNote(`/n${NOTES_REMEMBERED}.md`, "same")).not.toBeNull();
    expect(recallNote("/kept.md", "same")).not.toBeNull();
  });
});
