import { Facet } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import type { InlineContext, MarkdownConfig } from "@lezer/markdown";
import { tags as t } from "@lezer/highlight";
import { basename, dirname, isMarkdown, isWithin, stripExtension } from "../backend/types";

/**
 * Wiki links, as Obsidian writes them: `[[Note]]`, `[[Note|shown text]]` and
 * `[[Note#Heading]]`. A link names a note by its file name, without `.md`,
 * wherever it is in the vault; `[[Folder/Note]]` picks one when several notes
 * share a name. Inside a table the pipe is written `\|`, so it doesn't end the
 * cell.
 *
 * Nodes: `WikiLink`, with `WikiLinkMark` children for `[[`, `]]` and the pipe,
 * a `WikiLinkTarget` (the note, with any `#heading`) and, for `[[a|b]]`, a
 * `WikiLinkLabel`.
 */

const OPEN = 91; // [
const CLOSE = 93; // ]
const PIPE = 124; // |
const BACKSLASH = 92;
const NEWLINE = 10;
const BANG = 33;

function parseWikiLink(cx: InlineContext, next: number, start: number): number {
  if (next !== OPEN || cx.char(start + 1) !== OPEN) return -1;
  // `![[…]]` embeds a file; that isn't supported, so leave it as written.
  if (start > cx.offset && cx.char(start - 1) === BANG) return -1;
  let pipe = -1;
  let pipeEnd = -1;
  for (let i = start + 2; i < cx.end; i++) {
    const ch = cx.char(i);
    if (ch === NEWLINE || ch === OPEN) return -1;
    if (ch === PIPE && pipe < 0) {
      const escaped = cx.char(i - 1) === BACKSLASH;
      pipe = escaped ? i - 1 : i;
      pipeEnd = i + 1;
      continue;
    }
    if (ch !== CLOSE) continue;
    if (cx.char(i + 1) !== CLOSE) return -1;
    const targetEnd = pipe < 0 ? i : pipe;
    if (!cx.slice(start + 2, targetEnd).trim()) return -1;
    const children = [cx.elt("WikiLinkMark", start, start + 2), cx.elt("WikiLinkTarget", start + 2, targetEnd)];
    if (pipe >= 0) {
      children.push(cx.elt("WikiLinkMark", pipe, pipeEnd));
      if (i > pipeEnd) children.push(cx.elt("WikiLinkLabel", pipeEnd, i));
    }
    children.push(cx.elt("WikiLinkMark", i, i + 2));
    return cx.addElement(cx.elt("WikiLink", start, i + 2, children));
  }
  return -1;
}

export const wikiLinkSyntax: MarkdownConfig = {
  defineNodes: [
    { name: "WikiLink", style: t.link },
    { name: "WikiLinkMark", style: t.processingInstruction },
    { name: "WikiLinkTarget", style: t.url },
    { name: "WikiLinkLabel", style: t.link },
  ],
  parseInline: [{ name: "WikiLink", parse: parseWikiLink, before: "Link" }],
};

export interface WikiLinkParts {
  /** The target as written, heading included: `Note#Heading`. */
  target: string;
  /** The note part of the target: `Note`, or `Folder/Note`. */
  note: string;
  /** The heading after `#`, or "". */
  heading: string;
  /** What the link shows: the label, or else the target. */
  text: string;
}

/** Split a target as written into its note and heading. */
export function splitTarget(target: string): { note: string; heading: string } {
  const hash = target.indexOf("#");
  if (hash < 0) return { note: target.trim(), heading: "" };
  return { note: target.slice(0, hash).trim(), heading: target.slice(hash + 1).trim() };
}

/** The parts of a `WikiLink` node. */
export function wikiLinkParts(node: SyntaxNode, read: (from: number, to: number) => string): WikiLinkParts {
  const targetNode = node.getChild("WikiLinkTarget");
  const labelNode = node.getChild("WikiLinkLabel");
  const target = targetNode ? read(targetNode.from, targetNode.to) : "";
  const { note, heading } = splitTarget(target);
  const label = labelNode ? read(labelNode.from, labelNode.to).trim() : "";
  // `[[Note#Heading]]` reads "Note › Heading"; `[[#Heading]]` just "Heading".
  const shown = heading ? (note ? `${note} › ${heading}` : heading) : note;
  return { target, note, heading, text: label || shown };
}

// ---------------------------------------------------------------------------
// Which file a link names.

/** Paths compared with forward slashes, so Windows paths match too. */
const slashes = (path: string) => path.replace(/\\/g, "/");

interface WikiIndex {
  /** Lower-cased note name (no `.md`) or other file name, to the files with it. */
  byName: Map<string, string[]>;
  files: string[];
}

const indexes = new WeakMap<readonly string[], WikiIndex>();

function indexOf(files: readonly string[]): WikiIndex {
  let index = indexes.get(files);
  if (index) return index;
  const byName = new Map<string, string[]>();
  const add = (key: string, path: string) => {
    const list = byName.get(key);
    if (list) list.push(path);
    else byName.set(key, [path]);
  };
  for (const path of files) {
    const name = basename(path).toLowerCase();
    add(name, path);
    if (isMarkdown(name)) add(stripExtension(name), path);
  }
  index = { byName, files: [...files] };
  indexes.set(files, index);
  return index;
}

/** Of several files with the same name, the one in the linking note's folder, or nearest the top. */
function closest(paths: string[], fromPath: string | null): string {
  const dir = fromPath ? dirname(fromPath) : null;
  return [...paths].sort((a, b) => {
    const here = Number(dirname(b) === dir) - Number(dirname(a) === dir);
    if (here) return here;
    const depth = slashes(a).split("/").length - slashes(b).split("/").length;
    return depth || a.localeCompare(b);
  })[0];
}

/**
 * The file a wiki link's note part names, or null when none does. `Name`
 * matches a note `Name.md` (or a file called exactly `Name`) anywhere in the
 * vault, ignoring case; `Folder/Name` matches a path that ends that way.
 * `files` are absolute paths; pass the same array again to reuse its index.
 */
export function resolveWikiLink(note: string, files: readonly string[], fromPath: string | null): string | null {
  const want = note.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!want) return null;
  const index = indexOf(files);
  if (!want.includes("/")) {
    const found = index.byName.get(want.toLowerCase());
    return found?.length ? closest(found, fromPath) : null;
  }
  const lower = want.toLowerCase();
  const suffixes = [`/${lower}`, `/${lower}.md`, `/${lower}.markdown`];
  const found = index.files.filter((p) => {
    const l = slashes(p).toLowerCase();
    return suffixes.some((s) => l.endsWith(s));
  });
  return found.length ? closest(found, fromPath) : null;
}

/** How to write a link to `path`: its name, or its path in the vault when the name alone is ambiguous. */
export function wikiTargetFor(path: string, files: readonly string[], fromPath: string | null, root: string | null, withExtension = false): string {
  const name = basename(path);
  const short = withExtension || !isMarkdown(name) ? name : stripExtension(name);
  if (resolveWikiLink(short, files, fromPath) === path) return short;
  const relative = slashes(root && isWithin(path, root) ? path.slice(root.replace(/[\\/]+$/, "").length + 1) : path);
  return withExtension || !isMarkdown(relative) ? relative : stripExtension(relative);
}

// ---------------------------------------------------------------------------
// Editor wiring.

export interface WikiLinkConfig {
  /** Whether a link's note part names a file; links that don't are drawn as missing. */
  exists?: (note: string) => boolean;
  /** Follow a link (its whole target, heading included). */
  open?: (target: string, event: MouseEvent) => void;
}

export const wikiLinkConfig = Facet.define<WikiLinkConfig, WikiLinkConfig>({
  combine: (values) => values[0] ?? {},
});

/** The target of the wiki link under a DOM target, if it is a rendered one. */
export function wikiTargetAt(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  const el = target.closest<HTMLElement>("[data-wikilink]");
  return el?.dataset.wikilink ?? null;
}
