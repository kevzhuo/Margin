import { basename, dirname, isWithin, remapPath, stripExtension } from "../backend/types";

/**
 * Open tabs, as plain data. A tab works like a browser's: it shows one file at
 * a time and keeps its own back and forward history. Every function here
 * returns new tabs and leaves the ones it was given alone; the store decides
 * when to show them.
 */
export interface Tab {
  id: number;
  /** The files this tab has shown, oldest first. Never empty. */
  history: readonly string[];
  /** Where in `history` the tab is now. */
  index: number;
}

export interface OpenTabs {
  /** In the order they're shown. */
  tabs: readonly Tab[];
  /** The id of the tab in front, or null when no tab is open. */
  activeTab: number | null;
}

export const NO_TABS: OpenTabs = { tabs: [], activeTab: null };
/** How many files a tab's history goes back. */
export const HISTORY_MAX = 100;

let lastId = 0;

/** A tab showing `path`, with nothing to go back to. */
export function newTab(path: string): Tab {
  return { id: ++lastId, history: [path], index: 0 };
}

/** The file a tab shows. */
export function tabPath(tab: Tab): string {
  return tab.history[tab.index];
}

export function activeTabOf({ tabs, activeTab }: OpenTabs): Tab | undefined {
  return tabs.find((t) => t.id === activeTab);
}

/** Swap a tab for its new version. */
function withTab(open: OpenTabs, tab: Tab): OpenTabs {
  return { ...open, tabs: open.tabs.map((t) => (t.id === tab.id ? tab : t)) };
}

/**
 * Bring `path` to the front: the tab already showing it if there is one, else
 * the tab in front, whose forward history then ends here. With `inNewTab`, a
 * file that isn't open yet gets a tab of its own beside the one in front.
 */
export function openInTabs(open: OpenTabs, path: string, inNewTab = false): OpenTabs {
  const active = activeTabOf(open);
  if (active && tabPath(active) === path) return open;
  const showing = open.tabs.find((t) => tabPath(t) === path);
  if (showing) return { ...open, activeTab: showing.id };
  if (active && !inNewTab) {
    const history = [...active.history.slice(0, active.index + 1), path].slice(-HISTORY_MAX);
    return withTab(open, { ...active, history, index: history.length - 1 });
  }
  const tab = newTab(path);
  const at = active ? open.tabs.indexOf(active) + 1 : open.tabs.length;
  return { tabs: [...open.tabs.slice(0, at), tab, ...open.tabs.slice(at)], activeTab: tab.id };
}

/** Move the tab in front to another place in its history. */
export function goToHistory(open: OpenTabs, index: number): OpenTabs {
  const active = activeTabOf(open);
  return active ? withTab(open, { ...active, index }) : open;
}

/** Close a tab. If it was in front, the next one comes forward, or the one before when it was last. */
export function withoutTab(open: OpenTabs, id: number): OpenTabs {
  const at = open.tabs.findIndex((t) => t.id === id);
  if (at < 0) return open;
  const tabs = open.tabs.filter((t) => t.id !== id);
  const next = tabs[at] ?? tabs[at - 1];
  return { tabs, activeTab: open.activeTab === id ? (next?.id ?? null) : open.activeTab };
}

/** Move a tab to place `to` in the order, or to the nearest end when there's no such place. */
export function moveTab(open: OpenTabs, id: number, to: number): OpenTabs {
  const tab = open.tabs.find((t) => t.id === id);
  if (!tab) return open;
  const tabs = open.tabs.filter((t) => t !== tab);
  tabs.splice(Math.max(0, to), 0, tab);
  return { ...open, tabs };
}

/** The tab `delta` places along from the one in front, going round at the ends. */
export function neighbourTab({ tabs, activeTab }: OpenTabs, delta: -1 | 1): Tab | undefined {
  const at = tabs.findIndex((t) => t.id === activeTab);
  return at < 0 ? undefined : tabs[(at + delta + tabs.length) % tabs.length];
}

/** A file or folder moved: follow it in every tab's history. */
export function remapTabs(open: OpenTabs, from: string, to: string): OpenTabs {
  return { ...open, tabs: open.tabs.map((t) => ({ ...t, history: t.history.map((p) => remapPath(p, from, to)) })) };
}

/** A tab without the files at or under `gone` in its history, or null when that leaves nothing. */
function withoutFiles(tab: Tab, gone: string): Tab | null {
  const history: string[] = [];
  let index = 0;
  tab.history.forEach((path, i) => {
    if (isWithin(path, gone)) return;
    // Two visits to one file can end up side by side; keep one.
    if (history[history.length - 1] !== path) history.push(path);
    if (i <= tab.index) index = history.length - 1;
  });
  return history.length ? { ...tab, history, index } : null;
}

/**
 * The file or folder at `gone` was deleted: tabs showing it close, and the
 * others forget it. The last tab stays as long as it has a file to go back to.
 */
export function forgetInTabs(open: OpenTabs, gone: string): OpenTabs {
  return open.tabs.reduce((left, tab) => {
    const kept = withoutFiles(tab, gone);
    const closes = !kept || (isWithin(tabPath(tab), gone) && left.tabs.length > 1);
    return closes ? withoutTab(left, tab.id) : withTab(left, kept);
  }, open);
}

/**
 * The folder to show beside each file's name: only for files that share their
 * name with another, and null for the rest.
 */
export function foldersToShow(paths: readonly string[], vaultRoot: string): (string | null)[] {
  const name = (path: string) => stripExtension(basename(path)).toLowerCase();
  return paths.map((path) => {
    const shared = paths.some((other) => other !== path && name(other) === name(path));
    if (!shared) return null;
    const folder = dirname(path);
    return folder === vaultRoot ? basename(vaultRoot) : folder.slice(vaultRoot.length + 1);
  });
}
