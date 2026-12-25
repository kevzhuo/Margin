import { describe, expect, it } from "vitest";
import {
  HISTORY_MAX,
  NO_TABS,
  activeTabOf,
  foldersToShow,
  forgetInTabs,
  goToHistory,
  moveTab,
  neighbourTab,
  openInTabs,
  remapTabs,
  tabPath,
  withoutTab,
  type OpenTabs,
} from "./tabs";

const A = "/v/A.md";
const B = "/v/B.md";
const C = "/v/sub/C.md";

const paths = (open: OpenTabs) => open.tabs.map(tabPath);
const front = (open: OpenTabs) => {
  const tab = activeTabOf(open);
  return tab ? tabPath(tab) : null;
};
/** One tab per path, the last one in front. */
const tabsFor = (...files: string[]) => files.reduce((open, path) => openInTabs(open, path, true), NO_TABS);
const select = (open: OpenTabs, path: string): OpenTabs => ({ ...open, activeTab: open.tabs.find((t) => tabPath(t) === path)!.id });

describe("opening", () => {
  it("makes the first tab, then reuses it and keeps its history", () => {
    const open = openInTabs(openInTabs(NO_TABS, A), B);
    expect(paths(open)).toEqual([B]);
    expect(activeTabOf(open)).toMatchObject({ history: [A, B], index: 1 });
  });

  it("puts a new tab beside the one in front", () => {
    const open = openInTabs(select(tabsFor(A, B), A), C, true);
    expect(paths(open)).toEqual([A, C, B]);
    expect(front(open)).toBe(C);
  });

  it("goes to the tab already showing a file, even when asked for a new one", () => {
    const open = tabsFor(A, B);
    expect(front(openInTabs(open, A))).toBe(A);
    expect(front(openInTabs(open, A, true))).toBe(A);
    expect(openInTabs(open, A, true).tabs).toEqual(open.tabs);
    expect(openInTabs(open, B, true)).toBe(open);
  });

  it("drops the forward history when something new opens", () => {
    const back = goToHistory(openInTabs(openInTabs(NO_TABS, A), B), 0);
    expect(front(back)).toBe(A);
    expect(activeTabOf(openInTabs(back, C))).toMatchObject({ history: [A, C], index: 1 });
  });

  it("keeps a limited history", () => {
    let open = NO_TABS;
    for (let i = 0; i < HISTORY_MAX + 5; i++) open = openInTabs(open, `/v/${i}.md`);
    const tab = activeTabOf(open)!;
    expect(tab.history).toHaveLength(HISTORY_MAX);
    expect(tabPath(tab)).toBe(`/v/${HISTORY_MAX + 4}.md`);
  });
});

describe("closing and cycling", () => {
  it("brings the next tab forward, or the one before when the last closes", () => {
    const open = tabsFor(A, B, C);
    expect(front(withoutTab(select(open, B), open.tabs[1].id))).toBe(C);
    expect(front(withoutTab(open, open.tabs[2].id))).toBe(B);
  });

  it("leaves the tab in front alone when another closes", () => {
    const open = tabsFor(A, B, C);
    const left = withoutTab(open, open.tabs[0].id);
    expect(paths(left)).toEqual([B, C]);
    expect(front(left)).toBe(C);
  });

  it("ends with no tabs at all", () => {
    const open = tabsFor(A);
    expect(withoutTab(open, open.tabs[0].id)).toEqual(NO_TABS);
    expect(neighbourTab(NO_TABS, 1)).toBeUndefined();
  });

  it("goes round at the ends", () => {
    const open = tabsFor(A, B, C);
    expect(tabPath(neighbourTab(open, 1)!)).toBe(A);
    expect(tabPath(neighbourTab(open, -1)!)).toBe(B);
    expect(tabPath(neighbourTab(select(open, A), -1)!)).toBe(C);
  });
});

describe("changing the order", () => {
  it("moves a tab either way, leaving the one in front there", () => {
    const open = tabsFor(A, B, C);
    const [a, , c] = open.tabs;
    expect(paths(moveTab(open, a.id, 1))).toEqual([B, A, C]);
    expect(paths(moveTab(open, a.id, 2))).toEqual([B, C, A]);
    expect(paths(moveTab(open, c.id, 0))).toEqual([C, A, B]);
    expect(front(moveTab(open, a.id, 2))).toBe(C);
    expect(paths(open)).toEqual([A, B, C]);
  });

  it("stops at the ends, and ignores a tab that has closed", () => {
    const open = tabsFor(A, B, C);
    const [a, b] = open.tabs;
    expect(paths(moveTab(open, b.id, -1))).toEqual([B, A, C]);
    expect(paths(moveTab(open, a.id, 9))).toEqual([B, C, A]);
    expect(moveTab(open, -1, 0)).toBe(open);
  });
});

describe("files that move or go away", () => {
  it("follows a moved folder in every tab's history", () => {
    const open = remapTabs(openInTabs(tabsFor(A, C), B), "/v/sub", "/v/new/sub");
    expect(open.tabs.map((t) => t.history)).toEqual([[A], ["/v/new/sub/C.md", B]]);
  });

  it("closes a deleted file's tab and forgets it in the others", () => {
    // Two tabs: A, and one that went from B through C to B again.
    const open = openInTabs(openInTabs(tabsFor(A, B), C), B);
    const withoutC = forgetInTabs(open, "/v/sub");
    expect(withoutC.tabs.map((t) => t.history)).toEqual([[A], [B]]);
    expect(withoutC.tabs[1].index).toBe(0);
    const withoutB = forgetInTabs(open, B);
    expect(paths(withoutB)).toEqual([A]);
    expect(front(withoutB)).toBe(A);
  });

  it("keeps the last tab while it has something to go back to", () => {
    const open = openInTabs(tabsFor(A), B);
    expect(activeTabOf(forgetInTabs(open, B))).toMatchObject({ history: [A], index: 0 });
    expect(forgetInTabs(open, "/v")).toEqual(NO_TABS);
  });
});

describe("telling tabs apart", () => {
  it("shows the folder only for files that share a name", () => {
    expect(foldersToShow(["/v/Note.md", "/v/a/b/Note.md", "/v/a/Other.md"], "/v")).toEqual(["v", "a/b", null]);
    expect(foldersToShow([A, A], "/v")).toEqual([null, null]);
  });
});
