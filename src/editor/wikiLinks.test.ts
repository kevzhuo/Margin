import { describe, expect, it } from "vitest";
import { markdownLanguage } from "@codemirror/lang-markdown";
import type { MarkdownParser } from "@lezer/markdown";
import { mathSyntax } from "./mathSyntax";
import { resolveWikiLink, splitTarget, wikiLinkParts, wikiLinkSyntax, wikiTargetFor } from "./wikiLinks";
import { renderInline, markdownToText } from "./inlineMarkdown";

const parser = (markdownLanguage.parser as MarkdownParser).configure([mathSyntax, wikiLinkSyntax]);

/** Every wiki link in `src`: its source and parts. */
function links(src: string) {
  const out: { source: string; target: string; note: string; heading: string; text: string }[] = [];
  parser.parse(src).iterate({
    enter(n) {
      if (n.name !== "WikiLink") return;
      out.push({ source: src.slice(n.from, n.to), ...wikiLinkParts(n.node, (a, b) => src.slice(a, b)) });
      return false;
    },
  });
  return out;
}

describe("wiki link syntax", () => {
  it("reads plain, labelled and heading links", () => {
    expect(links("See [[Attention]], [[Neural Networks|networks]] and [[Attention#Variants]].")).toEqual([
      { source: "[[Attention]]", target: "Attention", note: "Attention", heading: "", text: "Attention" },
      { source: "[[Neural Networks|networks]]", target: "Neural Networks", note: "Neural Networks", heading: "", text: "networks" },
      { source: "[[Attention#Variants]]", target: "Attention#Variants", note: "Attention", heading: "Variants", text: "Attention › Variants" },
    ]);
  });

  it("reads links to a heading in the same note and paths", () => {
    expect(links("[[#Setup]] [[AI Theory/Attention]]").map((l) => [l.note, l.heading, l.text])).toEqual([
      ["", "Setup", "Setup"],
      ["AI Theory/Attention", "", "AI Theory/Attention"],
    ]);
  });

  it("takes an escaped pipe in a table as the label separator", () => {
    const table = "| Topic | Note |\n| - | - |\n| a | [[Attention\\|attention]] |\n";
    expect(links(table).map((l) => [l.note, l.text])).toEqual([["Attention", "attention"]]);
  });

  it("finds links in quotes, lists and table cells", () => {
    const doc = "> [!info] Read first\n> [[A]]\n\n- [[B]]\n\n| x |\n| - |\n| [[C]] |\n";
    expect(links(doc).map((l) => l.note)).toEqual(["A", "B", "C"]);
  });

  it("leaves things that aren't wiki links alone", () => {
    expect(links("[[]] [[ ]] [[a\nb]] [[a]b]] ![[image.png]] [not](a) [x]")).toEqual([]);
    expect(links("`[[code]]`")).toEqual([]);
  });

  it("keeps ordinary links working next to them", () => {
    const kinds: string[] = [];
    parser.parse("[a](b.md) [[C]] [d](e.md)").iterate({ enter: (n) => void (n.name.endsWith("Link") && kinds.push(n.name)) });
    expect(kinds).toEqual(["Link", "WikiLink", "Link"]);
  });

  it("splits a target into note and heading", () => {
    expect(splitTarget("Note # Part ")).toEqual({ note: "Note", heading: "Part" });
    expect(splitTarget("Note")).toEqual({ note: "Note", heading: "" });
  });
});

describe("wiki links in inline Markdown", () => {
  it("render as links that show their label", () => {
    const host = document.createElement("div");
    host.append(renderInline("see [[Attention|this]] and [[GPU Architecture]]"));
    const rendered = [...host.querySelectorAll<HTMLElement>(".cm-md-wikilink")].map((el) => [el.textContent, el.dataset.wikilink]);
    expect(rendered).toEqual([
      ["this", "Attention"],
      ["GPU Architecture", "GPU Architecture"],
    ]);
    expect(host.textContent).toBe("see this and GPU Architecture");
  });

  it("read as their text", () => {
    expect(markdownToText("- [[Attention|attention]] then [[Scaling Laws]]")).toBe("attention then Scaling Laws");
  });
});

describe("resolveWikiLink", () => {
  const files = [
    "/V/AI Infra/00 AI Infra Index.md",
    "/V/AI Infra/GPU Architecture.md",
    "/V/AI Theory/Attention.md",
    "/V/AI Theory/Notes.md",
    "/V/Notes.md",
    "/V/Archive/Old/Notes.md",
    "/V/papers/attention.pdf",
  ];

  it("finds a note by name anywhere, ignoring case", () => {
    expect(resolveWikiLink("GPU Architecture", files, "/V/AI Theory/Attention.md")).toBe("/V/AI Infra/GPU Architecture.md");
    expect(resolveWikiLink("gpu architecture", files, null)).toBe("/V/AI Infra/GPU Architecture.md");
    expect(resolveWikiLink("Attention.md", files, null)).toBe("/V/AI Theory/Attention.md");
  });

  it("finds other files by their full name", () => {
    expect(resolveWikiLink("attention.pdf", files, null)).toBe("/V/papers/attention.pdf");
    expect(resolveWikiLink("attention", files, null)).toBe("/V/AI Theory/Attention.md");
  });

  it("prefers the linking note's folder, then the one nearest the top", () => {
    expect(resolveWikiLink("Notes", files, "/V/AI Theory/Attention.md")).toBe("/V/AI Theory/Notes.md");
    expect(resolveWikiLink("Notes", files, "/V/AI Infra/GPU Architecture.md")).toBe("/V/Notes.md");
  });

  it("follows a path", () => {
    expect(resolveWikiLink("Old/Notes", files, null)).toBe("/V/Archive/Old/Notes.md");
    expect(resolveWikiLink("AI Theory/Notes.md", files, null)).toBe("/V/AI Theory/Notes.md");
    expect(resolveWikiLink("Nope/Notes", files, null)).toBeNull();
  });

  it("works with Windows paths", () => {
    const win = ["C:\\V\\AI Theory\\Attention.md", "C:\\V\\Notes.md"];
    expect(resolveWikiLink("Attention", win, null)).toBe("C:\\V\\AI Theory\\Attention.md");
    expect(resolveWikiLink("AI Theory/Attention", win, null)).toBe("C:\\V\\AI Theory\\Attention.md");
  });

  it("is null for a note that doesn't exist", () => {
    expect(resolveWikiLink("Mixture of Experts", files, null)).toBeNull();
    expect(resolveWikiLink("", files, null)).toBeNull();
  });
});

describe("wikiTargetFor", () => {
  const files = ["/V/A/Plan.md", "/V/B/Plan.md", "/V/A/Solo.md"];
  it("uses the name when it is enough, else the path in the vault", () => {
    expect(wikiTargetFor("/V/A/Solo.md", files, null, "/V")).toBe("Solo");
    expect(wikiTargetFor("/V/B/Plan.md", files, "/V/A/Solo.md", "/V")).toBe("B/Plan");
    expect(wikiTargetFor("/V/A/Plan.md", files, "/V/A/Solo.md", "/V")).toBe("Plan");
    expect(wikiTargetFor("/V/A/Solo.md", files, null, "/V", true)).toBe("Solo.md");
  });
});
