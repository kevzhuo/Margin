import { describe, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { buildBlockDecorations, buildDecorations, livePreview } from "./livePreview";
import { mathSyntax } from "./mathSyntax";
import { wikiLinkConfig, wikiLinkSyntax } from "./wikiLinks";
import { CalloutFoldWidget, CalloutHeadWidget, calloutToggles, toggleCallout } from "./callouts";
import { collect, dimmed, hidden, lineClass, stateOf } from "./testUtils";
import { MathWidget } from "./mathRender";
import { TableWidget } from "./widgets";

const decos = (doc: string, cursor = doc.length, focused = true) => collect(buildDecorations(stateOf(doc, cursor), focused), doc);
const blocks = (state: EditorState, focused = true) => collect(buildBlockDecorations(state, focused), state.doc.toString());

describe("wiki links in the editor", () => {
  const doc = "See [[Attention]] and [[Neural Networks|networks]].\n\nend";

  it("hide their brackets, and a label hides the target", () => {
    const d = decos(doc);
    const shown = (from: number, to: number) => d.some((x) => hidden(x) && x.from === from && x.to === to);
    const a = doc.indexOf("[[Attention");
    expect(shown(a, a + 2)).toBe(true);
    expect(shown(a + 11, a + 13)).toBe(true);
    const b = doc.indexOf("[[Neural");
    // `[[`, `Neural Networks|` and `]]` are hidden; "networks" shows.
    expect(shown(b, b + 2)).toBe(true);
    expect(shown(b + 2, b + 2 + "Neural Networks|".length)).toBe(true);
    expect(d.some((x) => x.kind === "mark" && x.cls.includes("cm-md-wikilink") && x.attrs["data-wikilink"] === "Neural Networks")).toBe(true);
  });

  it("show their source, muted, at the caret", () => {
    const d = decos(doc, doc.indexOf("Attention") + 2);
    const a = doc.indexOf("[[Attention");
    expect(d.some((x) => dimmed(x) && x.from === a && x.to === a + 2)).toBe(true);
    expect(d.some((x) => hidden(x) && x.from === a)).toBe(false);
  });

  it("are drawn as missing when no note has the name", () => {
    const state = EditorState.create({
      doc,
      selection: EditorSelection.single(doc.length),
      extensions: [
        markdown({ base: markdownLanguage, extensions: [mathSyntax, wikiLinkSyntax] }),
        livePreview(),
        wikiLinkConfig.of({ exists: (note) => note === "Attention" }),
      ],
    });
    const links = collect(buildDecorations(state, true), doc).filter((x) => x.cls.includes("cm-md-wikilink"));
    expect(links.map((x) => [x.attrs["data-wikilink"], x.cls.includes("cm-md-wikilink-missing")])).toEqual([
      ["Attention", false],
      ["Neural Networks", true],
    ]);
  });
});

describe("callouts", () => {
  const doc = "> [!info] Before you read\n> Prerequisites: [[Attention]].\n\nafter";

  it("draw a box with an icon for `> [!type]`, not a link", () => {
    const d = decos(doc);
    expect(d.some((x) => lineClass(x, "cm-md-callout") && lineClass(x, "cm-md-callout-title") && lineClass(x, "cm-md-callout-blue") && x.from === 0)).toBe(true);
    expect(d.some((x) => lineClass(x, "cm-md-callout-last") && x.from === doc.indexOf("> Prereq"))).toBe(true);
    const head = d.find((x) => x.widget === "CalloutHeadWidget");
    expect(head && [head.from, head.to]).toEqual([0, "> [!info] ".length]);
    // `[!info]` would otherwise read as a link.
    expect(d.some((x) => x.cls.includes("cm-md-link") && x.from < 10)).toBe(false);
    expect(d.some((x) => x.widget === "CalloutFoldWidget")).toBe(false);
  });

  it("show `> [!type]` muted while the caret is on the title", () => {
    const d = decos(doc, 12);
    expect(d.some((x) => x.widget === "CalloutHeadWidget")).toBe(false);
    expect(d.some((x) => dimmed(x) && x.text === "[!info] ")).toBe(true);
  });

  it("stay plain quotes without `[!type]`", () => {
    const d = decos("> just a quote\n\nx");
    expect(d.some((x) => lineClass(x, "cm-md-quote"))).toBe(true);
    expect(d.some((x) => lineClass(x, "cm-md-callout"))).toBe(false);
  });

  it("name an untitled callout by its type, and unknown types look like notes", () => {
    const d = decos("> [!faq]\n> body\n\n> [!custom] Mine\n> body\n\nx");
    const heads = d.filter((x) => x.widget === "CalloutHeadWidget").map((x) => (x.widgetObj as CalloutHeadWidget).callout);
    expect(heads.map((c) => [c.type, c.title])).toEqual([
      ["faq", ""],
      ["custom", "Mine"],
    ]);
    expect(d.some((x) => lineClass(x, "cm-md-callout-orange"))).toBe(true);
    expect(d.filter((x) => lineClass(x, "cm-md-callout-blue") && lineClass(x, "cm-md-callout-title"))).toHaveLength(1);
    const host = document.createElement("div");
    host.append(new CalloutHeadWidget(heads[0], false).toDOM({} as never));
    expect(host.textContent).toBe("Faq");
  });
});

describe("folding callouts", () => {
  const doc = "> [!question]- Why does GQA help?\n> It shares key/value heads.\n> So the cache shrinks.\n\nafter";
  const bodyFrom = doc.indexOf("> It");
  const bodyTo = doc.indexOf("\n\nafter");

  it("hide a `-` callout's body until it is opened", () => {
    const state = stateOf(doc, doc.length);
    const hiddenBody = blocks(state).filter((x) => x.kind === "replace" && x.block);
    expect(hiddenBody.map((x) => [x.from, x.to])).toEqual([[bodyFrom, bodyTo]]);
    const d = collect(buildDecorations(state, true), doc);
    expect(d.some((x) => lineClass(x, "cm-md-callout-folded") && lineClass(x, "cm-md-callout-last") && x.from === 0)).toBe(true);
    const fold = d.find((x) => x.widget === "CalloutFoldWidget");
    expect((fold?.widgetObj as CalloutFoldWidget).folded).toBe(true);
    expect(fold?.from).toBe(doc.indexOf("\n"));
  });

  it("open while the caret is inside", () => {
    expect(blocks(stateOf(doc, 5)).some((x) => x.kind === "replace" && x.block)).toBe(false);
  });

  it("open and close with toggleCallout, which keeps its place as the note changes", () => {
    let state = stateOf(doc, doc.length);
    state = state.update({ effects: toggleCallout.of(0) }).state;
    expect(blocks(state).some((x) => x.kind === "replace" && x.block)).toBe(false);
    const d = collect(buildDecorations(state, true), doc);
    expect((d.find((x) => x.widget === "CalloutFoldWidget")?.widgetObj as CalloutFoldWidget).folded).toBe(false);

    // Text typed above moves the callout; it stays open.
    state = state.update({ changes: { from: 0, insert: "Intro\n\n" } }).state;
    expect(state.field(calloutToggles)).toEqual([7]);
    expect(blocks(state).some((x) => x.kind === "replace" && x.block)).toBe(false);

    state = state.update({ effects: toggleCallout.of(7) }).state;
    expect(blocks(state).filter((x) => x.kind === "replace" && x.block)).toHaveLength(1);
  });

  it("start open with `+`, and fold when toggled", () => {
    const open = "> [!tip]+ Hint\n> body\n\nx";
    let state = stateOf(open, open.length);
    expect(blocks(state).some((x) => x.kind === "replace" && x.block)).toBe(false);
    state = state.update({ effects: toggleCallout.of(0) }).state;
    expect(blocks(state).filter((x) => x.kind === "replace" && x.block)).toHaveLength(1);
  });

  it("show everything when the editor isn't focused, unless folded", () => {
    // Unfocused, the caret doesn't count: a folded callout stays folded.
    expect(blocks(stateOf(doc, 5), false).filter((x) => x.kind === "replace" && x.block)).toHaveLength(1);
  });
});

describe("tables and formulas inside callouts", () => {
  it("carry the callout's box", () => {
    const doc = "> [!example] Worked example\n> Cost:\n> $$6ND$$\n> | a | b |\n> | - | - |\n> | 1 | 2 |\n\nafter";
    const d = blocks(stateOf(doc, doc.length));
    const math = d.find((x) => x.widget === "MathWidget")?.widgetObj as MathWidget;
    expect(math.frame).toBe("cm-md-in-callout cm-md-callout-purple");
    const table = d.find((x) => x.widget === "TableWidget")?.widgetObj as TableWidget;
    expect(table.nest.frame).toBe("cm-md-in-callout cm-md-callout-purple cm-md-callout-last");
  });
});
