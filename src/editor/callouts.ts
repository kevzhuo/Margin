import { StateEffect, StateField, type EditorState, type Text } from "@codemirror/state";
import { WidgetType, type EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";

/**
 * Callouts, as Obsidian writes them: a quote whose first line starts with
 * `[!type]`, then an optional title.
 *
 *     > [!info] Before you read
 *     > Body text…
 *
 * `[!type]-` starts folded and `[!type]+` starts open; either can be folded
 * and unfolded. Folding is part of the view, never written to the note. A
 * folded callout opens while the caret is in it.
 */

/** `> [!type]` with its fold sign and the space after, at the start of a quote. */
const HEAD = /^(>[ \t]?)\[!([A-Za-z][\w-]*)\]([+-]?)[ \t]*/;

export type CalloutColor = "blue" | "cyan" | "green" | "orange" | "red" | "purple" | "gray";

interface Kind {
  color: CalloutColor;
  icon: keyof typeof ICONS;
}

const KINDS: Record<string, Kind> = {
  note: { color: "blue", icon: "pencil" },
  info: { color: "blue", icon: "info" },
  todo: { color: "blue", icon: "check-circle" },
  abstract: { color: "cyan", icon: "clipboard" },
  summary: { color: "cyan", icon: "clipboard" },
  tldr: { color: "cyan", icon: "clipboard" },
  tip: { color: "cyan", icon: "flame" },
  hint: { color: "cyan", icon: "flame" },
  important: { color: "cyan", icon: "flame" },
  success: { color: "green", icon: "check" },
  check: { color: "green", icon: "check" },
  done: { color: "green", icon: "check" },
  question: { color: "orange", icon: "help" },
  help: { color: "orange", icon: "help" },
  faq: { color: "orange", icon: "help" },
  warning: { color: "orange", icon: "alert" },
  caution: { color: "orange", icon: "alert" },
  attention: { color: "orange", icon: "alert" },
  failure: { color: "red", icon: "x" },
  fail: { color: "red", icon: "x" },
  missing: { color: "red", icon: "x" },
  danger: { color: "red", icon: "zap" },
  error: { color: "red", icon: "zap" },
  bug: { color: "red", icon: "bug" },
  example: { color: "purple", icon: "list" },
  quote: { color: "gray", icon: "quote" },
  cite: { color: "gray", icon: "quote" },
};

/** Lucide-style 24×24 stroke icons. */
const ICONS = {
  pencil: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  "check-circle": '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  clipboard: '<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>',
  flame: '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.4-.5-2-1-3-1.1-2.1-.2-4.1 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.2.4-2.3 1-3.3.3 1.6 1.3 2.8 2.5 2.8Z"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  help: '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
  alert: '<path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  x: '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
  zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
  bug: '<rect x="8" y="6" width="8" height="14" rx="4"/><path d="M19 7l-3 2"/><path d="M5 7l3 2"/><path d="M19 19l-3-2"/><path d="M5 19l3-2"/><path d="M20 13h-4"/><path d="M4 13h4"/><path d="m10 4 1 2"/><path d="m14 4-1 2"/>',
  list: '<path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/>',
  quote: '<path d="M3 21c3 0 7-1 7-8V5c0-1.3-.8-2-2-2H4c-1.3 0-2 .8-2 2v6c0 1.3.8 2 2 2h3c0 4-2 6-4 6"/><path d="M15 21c3 0 7-1 7-8V5c0-1.3-.8-2-2-2h-4c-1.3 0-2 .8-2 2v6c0 1.3.8 2 2 2h3c0 4-2 6-4 6"/>',
} as const;

const CHEVRON = '<path d="m6 9 6 6 6-6"/>';

export interface Callout {
  /** The callout's type in lower case, as written: "info", "question". */
  type: string;
  color: CalloutColor;
  icon: keyof typeof ICONS;
  /** `-` folded at first, `+` open at first, "" can't fold. */
  fold: "" | "+" | "-";
  /** The title as written, or "" (then the type names it). */
  title: string;
  /** Start of the title line: the key the fold state is kept under. */
  lineFrom: number;
  /** Where `>` starts on the title line. */
  markFrom: number;
  /** Where `[!type]` starts and where it ends, its fold sign and the space after included. */
  headFrom: number;
  headTo: number;
  /** The quote: from its `>` to the end of its last line. */
  from: number;
  to: number;
}

/** The callout a `Blockquote` node is, or null for a plain quote. */
export function calloutAt(node: SyntaxNode, doc: Text): Callout | null {
  const line = doc.lineAt(node.from);
  const m = HEAD.exec(doc.sliceString(node.from, line.to));
  if (!m) return null;
  const type = m[2].toLowerCase();
  const kind = KINDS[type] ?? KINDS.note;
  const headFrom = node.from + m[1].length;
  const headTo = node.from + m[0].length;
  return {
    type,
    color: kind.color,
    icon: kind.icon,
    fold: m[3] as Callout["fold"],
    title: doc.sliceString(headTo, line.to).trim(),
    lineFrom: line.from,
    markFrom: node.from,
    headFrom,
    headTo,
    from: node.from,
    to: doc.lineAt(node.to).to,
  };
}

/** "question" → "Question", for a callout without a title. */
export const calloutLabel = (type: string) => type.charAt(0).toUpperCase() + type.slice(1);

// ---------------------------------------------------------------------------
// Fold state: the callouts whose state differs from how they start, by the
// start of their title line.

export const toggleCallout = StateEffect.define<number>({ map: (pos, change) => change.mapPos(pos, 1) });

export const calloutToggles = StateField.define<readonly number[]>({
  create: () => [],
  update(value, tr) {
    let next = tr.docChanged ? value.map((pos) => tr.changes.mapPos(pos, 1)) : value;
    for (const e of tr.effects) {
      if (!e.is(toggleCallout)) continue;
      next = next.includes(e.value) ? next.filter((p) => p !== e.value) : [...next, e.value];
    }
    return next;
  },
});

/** Whether a callout is folded right now, before the caret is taken into account. */
export function calloutFolded(state: EditorState, callout: Callout): boolean {
  if (!callout.fold) return false;
  const toggled = state.field(calloutToggles, false)?.includes(callout.lineFrom) ?? false;
  return (callout.fold === "-") !== toggled;
}

// ---------------------------------------------------------------------------
// Widgets.

function svg(body: string, cls: string): SVGElement {
  const el = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  el.setAttribute("viewBox", "0 0 24 24");
  el.setAttribute("fill", "none");
  el.setAttribute("stroke", "currentColor");
  el.setAttribute("stroke-width", "2");
  el.setAttribute("stroke-linecap", "round");
  el.setAttribute("stroke-linejoin", "round");
  el.setAttribute("aria-hidden", "true");
  el.setAttribute("class", cls);
  el.innerHTML = body;
  return el;
}

/** Fold or unfold the callout whose title line holds `dom`. */
function toggleFrom(view: EditorView, dom: HTMLElement) {
  const line = view.state.doc.lineAt(view.posAtDOM(dom));
  view.dispatch({ effects: toggleCallout.of(line.from) });
}

/** Stands for `> [!type]-` on the title line: the icon, and the type when there's no title. */
export class CalloutHeadWidget extends WidgetType {
  constructor(
    readonly callout: Pick<Callout, "type" | "icon" | "fold" | "title">,
    readonly folded: boolean,
  ) {
    super();
  }
  eq(other: CalloutHeadWidget) {
    const a = this.callout;
    const b = other.callout;
    return a.type === b.type && a.icon === b.icon && a.fold === b.fold && a.title === b.title && this.folded === other.folded;
  }
  toDOM(view: EditorView) {
    const wrap = document.createElement("span");
    wrap.className = "cm-md-callout-head";
    wrap.appendChild(svg(ICONS[this.callout.icon], "cm-md-callout-icon"));
    if (!this.callout.title) {
      const label = document.createElement("span");
      label.className = "cm-md-callout-label";
      label.textContent = calloutLabel(this.callout.type);
      wrap.appendChild(label);
    }
    if (this.callout.fold) {
      wrap.classList.add("cm-md-callout-toggle");
      wrap.addEventListener("mousedown", (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        toggleFrom(view, wrap);
      });
    }
    return wrap;
  }
  ignoreEvent() {
    return !!this.callout.fold;
  }
}

/** The fold arrow at the end of a foldable callout's title line. */
export class CalloutFoldWidget extends WidgetType {
  constructor(
    readonly folded: boolean,
    readonly title: string,
  ) {
    super();
  }
  eq(other: CalloutFoldWidget) {
    return other.folded === this.folded && other.title === this.title;
  }
  toDOM(view: EditorView) {
    const button = document.createElement("span");
    button.className = this.folded ? "cm-md-callout-fold is-folded" : "cm-md-callout-fold";
    button.setAttribute("role", "button");
    button.setAttribute("aria-expanded", String(!this.folded));
    button.setAttribute("aria-label", this.folded ? `Show “${this.title}”` : `Hide “${this.title}”`);
    button.title = this.folded ? "Show" : "Hide";
    button.appendChild(svg(CHEVRON, "cm-md-callout-chevron"));
    button.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      toggleFrom(view, button);
    });
    return button;
  }
  ignoreEvent() {
    return true;
  }
}
