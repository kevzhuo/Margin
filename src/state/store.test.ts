import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEMO_ROOT, MemoryBackend } from "../backend/memory";
import { flattenFiles, type WatchEvent } from "../backend/types";

const R = DEMO_ROOT;
const DESIGN = `${R}/Projects/Editor design notes.md`;
const ROADMAP = `${R}/Projects/Roadmap.md`;

class FakeBackend extends MemoryBackend {
  watchers: ((e: WatchEvent) => void)[] = [];
  writes: [string, string][] = [];
  override async watch(_root: string, onEvent: (e: WatchEvent) => void) {
    this.watchers.push(onEvent);
    return () => {
      this.watchers = this.watchers.filter((l) => l !== onEvent);
    };
  }
  override async writeNote(path: string, content: string) {
    this.writes.push([path, content]);
    await super.writeNote(path, content);
  }
  fire(e: WatchEvent) {
    for (const l of this.watchers) l(e);
  }
}

type Store = typeof import("./store");

let backend: FakeBackend;
let mod: Store;

async function fresh() {
  vi.resetModules();
  localStorage.clear();
  backend = new FakeBackend();
  window.__MARGIN_BACKEND__ = backend;
  mod = await import("./store");
  await mod.useStore.getState().init();
  return mod.useStore;
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  delete window.__MARGIN_BACKEND__;
});

describe("init", () => {
  it("opens the demo vault and the design notes first", async () => {
    const store = await fresh();
    const s = store.getState();
    expect(s.ready).toBe(true);
    expect(s.vaultRoot).toBe(R);
    expect(s.activePath).toBe(DESIGN);
    expect(s.content?.startsWith("# Editor design notes")).toBe(true);
    expect(s.tree.map((n) => n.name)).toEqual(["Journal", "Projects", "Reading", "Templates", "Inbox.md"]);
    expect(s.expandedDirs[`${R}/Projects`]).toBe(true);
  });
  it("reopens the last note from settings", async () => {
    let store = await fresh();
    await store.getState().openNote(ROADMAP);
    expect(JSON.parse(localStorage.getItem("margin.settings.v1")!).lastNote).toBe(ROADMAP);
    // keep settings but reset the module
    vi.resetModules();
    window.__MARGIN_BACKEND__ = backend;
    mod = await import("./store");
    store = mod.useStore;
    await store.getState().init();
    expect(store.getState().activePath).toBe(ROADMAP);
  });
});

describe("autosave", () => {
  it("marks dirty and writes after the delay", async () => {
    const store = await fresh();
    store.getState().updateContent("# changed");
    expect(store.getState().dirty).toBe(true);
    expect(backend.writes.length).toBe(0);
    await vi.advanceTimersByTimeAsync(mod.SAVE_DELAY_MS + 10);
    expect(backend.writes).toEqual([[DESIGN, "# changed"]]);
    expect(store.getState().dirty).toBe(false);
    expect(store.getState().saveState).toBe("saved");
    expect(await backend.readNote(DESIGN)).toBe("# changed");
  });
  it("coalesces rapid edits into one write", async () => {
    const store = await fresh();
    store.getState().updateContent("a");
    await vi.advanceTimersByTimeAsync(200);
    store.getState().updateContent("ab");
    await vi.advanceTimersByTimeAsync(200);
    store.getState().updateContent("abc");
    await vi.advanceTimersByTimeAsync(mod.SAVE_DELAY_MS + 10);
    expect(backend.writes).toEqual([[DESIGN, "abc"]]);
  });
  it("is not dirty when the text returns to the saved version", async () => {
    const store = await fresh();
    const original = store.getState().content!;
    store.getState().updateContent(original + "x");
    expect(store.getState().dirty).toBe(true);
    store.getState().updateContent(original);
    expect(store.getState().dirty).toBe(false);
    await vi.advanceTimersByTimeAsync(mod.SAVE_DELAY_MS + 10);
    expect(backend.writes.length).toBe(0);
  });
  it("flushes a pending save before opening another note", async () => {
    const store = await fresh();
    store.getState().updateContent("pending");
    await store.getState().openNote(ROADMAP);
    expect(backend.writes).toEqual([[DESIGN, "pending"]]);
    expect(store.getState().activePath).toBe(ROADMAP);
    expect(store.getState().dirty).toBe(false);
    expect(store.getState().content?.startsWith("# Roadmap")).toBe(true);
  });
  it("flushSave is a no-op without edits", async () => {
    const store = await fresh();
    await store.getState().flushSave();
    expect(backend.writes.length).toBe(0);
  });
});

describe("file operations run in order", () => {
  it("an autosave during a slow rename goes to the renamed file and doesn't bring the old one back", async () => {
    const store = await fresh();
    let finishRename!: () => void;
    const renamePath = backend.renamePath.bind(backend);
    backend.renamePath = async (from, to) => {
      await new Promise<void>((resolve) => (finishRename = resolve));
      await renamePath(from, to);
    };
    const renaming = store.getState().renamePath(DESIGN, "Design");
    await vi.advanceTimersByTimeAsync(0);
    // Typing while the rename is still on its way: the autosave has to wait for it.
    store.getState().updateContent("# Editor design notes\n\nNew text");
    const saving = store.getState().flushSave();
    await vi.advanceTimersByTimeAsync(0);
    expect(backend.writes).toEqual([]);
    finishRename();
    await Promise.all([renaming, saving]);
    expect(store.getState().activePath).toBe(`${R}/Projects/Design.md`);
    expect(await backend.readNote(`${R}/Projects/Design.md`)).toBe("# Editor design notes\n\nNew text");
    await expect(backend.readNote(DESIGN)).rejects.toThrow();
  });

  it("closing the vault saves what was typed", async () => {
    const store = await fresh();
    store.getState().updateContent("typed just before closing");
    await store.getState().closeVault();
    expect(await backend.readNote(DESIGN)).toBe("typed just before closing");
    expect(store.getState().vaultRoot).toBeNull();
  });
});

describe("external changes", () => {
  it("reloads a note with nothing unsaved when another program changes it", async () => {
    const store = await fresh();
    const before = store.getState().contentVersion;
    await backend.writeNote(DESIGN, "# from disk");
    backend.fire({ kind: "modify", paths: [DESIGN] });
    await vi.advanceTimersByTimeAsync(10);
    expect(store.getState().content).toBe("# from disk");
    expect(store.getState().contentVersion).toBe(before + 1);
  });

  it("never puts a note's reloaded text into a note opened while it was read", async () => {
    const store = await fresh();
    const roadmapText = await backend.readNote(ROADMAP);
    await backend.writeNote(DESIGN, "# Editor design notes\n\nChanged elsewhere\n");
    // Reading the changed note back is slow; the user opens the roadmap meanwhile.
    const read = backend.readNote.bind(backend);
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    backend.readNote = async (path) => {
      const text = await read(path);
      if (path === DESIGN) await slow;
      return text;
    };
    const reload = store.getState().syncFromDisk();
    await store.getState().openNote(ROADMAP);
    release();
    await reload;
    expect(store.getState().activePath).toBe(ROADMAP);
    expect(store.getState().content).toBe(roadmapText);
    store.getState().updateContent(`${roadmapText}More\n`);
    await store.getState().flushSave();
    expect(await read(ROADMAP)).toBe(`${roadmapText}More\n`);
  });

  it("keeps Margin's unsaved edits over a change made elsewhere, without asking", async () => {
    const store = await fresh();
    store.getState().updateContent("local edit");
    await backend.writeNote(DESIGN, "# from disk");
    const before = store.getState().contentVersion;
    backend.fire({ kind: "modify", paths: [DESIGN] });
    await vi.advanceTimersByTimeAsync(10);
    expect(store.getState().contentVersion).toBe(before);
    expect(store.getState().dirty).toBe(false);
    expect(await backend.readNote(DESIGN)).toBe("local edit");
  });

  it("ignores its own save coming back while you keep typing", async () => {
    const store = await fresh();
    store.getState().updateContent("first draft");
    await store.getState().flushSave();
    // More typing, not saved yet, when the watcher reports the save.
    store.getState().updateContent("first draft, continued");
    backend.writes.length = 0;
    const before = store.getState().contentVersion;
    backend.fire({ kind: "modify", paths: [DESIGN] });
    await vi.advanceTimersByTimeAsync(10);
    expect(store.getState().contentVersion).toBe(before);
    expect(store.getState().dirty).toBe(true);
    // Nothing was forced: the edit saves on the usual schedule.
    expect(backend.writes).toEqual([]);
    await vi.advanceTimersByTimeAsync(mod.SAVE_DELAY_MS);
    expect(await backend.readNote(DESIGN)).toBe("first draft, continued");
  });

  it("a rename reported for the open note, mid-typing, neither reloads it nor shows an error", async () => {
    const store = await fresh();
    store.getState().updateContent("# Design\n\nStill typing");
    const before = store.getState().contentVersion;
    // The watcher can report a rename (Margin's own title sync, or one made in
    // Finder) by the old path, which no longer exists.
    await backend.renamePath(DESIGN, `${R}/Renamed.md`);
    backend.fire({ kind: "rename", paths: [DESIGN, `${R}/Renamed.md`] });
    await vi.advanceTimersByTimeAsync(10);
    expect(store.getState().contentVersion).toBe(before);
    expect(store.getState().dirty).toBe(true);
    expect(store.getState().toasts).toEqual([]);
  });

  it("reloads a note another editor saved by swapping in a new file (reported as a rename)", async () => {
    const store = await fresh();
    await backend.writeNote(DESIGN, "# saved by another editor");
    backend.fire({ kind: "rename", paths: [DESIGN] });
    await vi.advanceTimersByTimeAsync(10);
    expect(store.getState().content).toBe("# saved by another editor");
  });

  it("ignores a modify event for a note that matches what we saved", async () => {
    const store = await fresh();
    const before = store.getState().contentVersion;
    backend.fire({ kind: "modify", paths: [DESIGN] });
    await vi.advanceTimersByTimeAsync(10);
    expect(store.getState().contentVersion).toBe(before);
  });

  it("refreshes the tree on create and remove events", async () => {
    const store = await fresh();
    await backend.writeNote(`${R}/Fresh.md`, "# fresh");
    backend.fire({ kind: "create", paths: [`${R}/Fresh.md`] });
    await vi.advanceTimersByTimeAsync(200);
    expect(store.getState().tree.some((n) => n.name === "Fresh.md")).toBe(true);
  });
});


describe("files", () => {
  it("creates a note and opens it with its title selected for typing", async () => {
    const store = await fresh();
    const path = await store.getState().createNote();
    // Beside the open note, which is in Projects.
    expect(path).toBe(`${R}/Projects/Untitled.md`);
    expect(store.getState().activePath).toBe(path);
    expect(store.getState().renaming).toBeNull();
    expect(store.getState().jump).toEqual({ path, line: 1, query: "Untitled", flash: false });
    expect(flattenFiles(store.getState().tree).some((n) => n.path === path)).toBe(true);
    expect(store.getState().expandedDirs[`${R}/Projects`]).toBe(true);
  });
  it("puts a new note at the top level when no note is open, or in a folder it's given", async () => {
    const store = await fresh();
    expect(await store.getState().createNote(`${R}/Journal`, "Plan")).toBe(`${R}/Journal/Plan.md`);
    store.setState({ activePath: null });
    expect(await store.getState().createNote(undefined, "Loose")).toBe(`${R}/Loose.md`);
  });
  it("creates a note in rename mode when title syncing is off", async () => {
    const store = await fresh();
    store.getState().setTitleSync(false);
    const path = await store.getState().createNote();
    expect(store.getState().renaming).toBe(path);
  });
  it("renames the active note, keeps it active, and retitles it", async () => {
    const store = await fresh();
    await store.getState().renamePath(DESIGN, "Design");
    expect(store.getState().activePath).toBe(`${R}/Projects/Design.md`);
    expect(store.getState().renaming).toBeNull();
    await store.getState().flushSave();
    expect(await backend.readNote(`${R}/Projects/Design.md`)).toMatch(/^# Design\n/);
  });
  it("renames a folder containing the active note", async () => {
    const store = await fresh();
    await store.getState().renamePath(`${R}/Projects`, "Work");
    expect(store.getState().activePath).toBe(`${R}/Work/Editor design notes.md`);
  });
  it("cancels a rename with an empty name", async () => {
    const store = await fresh();
    store.getState().setRenaming(DESIGN);
    await store.getState().renamePath(DESIGN, "   ");
    expect(store.getState().activePath).toBe(DESIGN);
    expect(store.getState().renaming).toBeNull();
  });
  it("deletes the active note and clears the editor", async () => {
    const store = await fresh();
    await store.getState().deletePath(DESIGN);
    expect(store.getState().activePath).toBeNull();
    expect(store.getState().tree.find((n) => n.name === "Projects")!.children!.map((c) => c.name)).toEqual(["Roadmap.md", "Tauri vs Electron.md"]);
  });
});

describe("ui state", () => {
  it("cycles the theme and persists it", async () => {
    const store = await fresh();
    expect(store.getState().theme).toBe("system");
    store.getState().cycleTheme();
    expect(store.getState().theme).toBe("light");
    store.getState().cycleTheme();
    expect(store.getState().theme).toBe("dark");
    expect(JSON.parse(localStorage.getItem("margin.settings.v1")!).theme).toBe("dark");
  });
  it("toggles panels and folders", async () => {
    const store = await fresh();
    store.getState().toggleSidebar();
    store.getState().toggleOutline();
    store.getState().toggleDir(`${R}/Projects`);
    const s = store.getState();
    expect(s.sidebarOpen).toBe(false);
    expect(s.outlineOpen).toBe(false);
    expect(s.expandedDirs[`${R}/Projects`]).toBe(false);
  });
  it("derives titles and breadcrumbs", async () => {
    await fresh();
    expect(mod.noteTitle(DESIGN)).toBe("Editor design notes");
    expect(mod.crumbsFor(R, DESIGN)).toEqual(["Projects", "Editor design notes"]);
    expect(mod.crumbsFor(null, DESIGN)).toEqual([]);
  });
});

describe("navigation history", () => {
  const INBOX = `${R}/Inbox.md`;

  it("goes back and forward, and a new note drops the forward stack", async () => {
    const store = await fresh();
    const s = () => store.getState();
    await s().openNote(ROADMAP);
    await s().openNote(INBOX);
    expect(s().history).toEqual([DESIGN, ROADMAP, INBOX]);
    expect(mod.canGoBack(s())).toBe(true);
    expect(mod.canGoForward(s())).toBe(false);

    await s().goBack();
    expect(s().activePath).toBe(ROADMAP);
    await s().goBack();
    expect(s().activePath).toBe(DESIGN);
    expect(mod.canGoBack(s())).toBe(false);
    await s().goForward();
    expect(s().activePath).toBe(ROADMAP);

    const journal = `${R}/Journal/2026-11-04.md`;
    await s().openNote(journal);
    expect(s().history).toEqual([DESIGN, ROADMAP, journal]);
    expect(mod.canGoForward(s())).toBe(false);
  });

  it("skips notes that were deleted", async () => {
    const store = await fresh();
    const s = () => store.getState();
    await s().openNote(ROADMAP);
    await s().openNote(INBOX);
    await s().deletePath(ROADMAP);
    expect(s().history).toEqual([DESIGN, INBOX]);
    await s().goBack();
    expect(s().activePath).toBe(DESIGN);
  });

  it("keeps a most-recently-used list", async () => {
    const store = await fresh();
    const s = () => store.getState();
    await s().openNote(ROADMAP);
    await s().openNote(INBOX);
    await s().openNote(ROADMAP);
    expect(s().recent.slice(0, 3)).toEqual([ROADMAP, INBOX, DESIGN]);
  });
});

describe("jumps", () => {
  it("records where to put the caret, and bumps a version for the open note", async () => {
    const store = await fresh();
    const s = () => store.getState();
    await s().openNote(ROADMAP, { jump: { line: 3, query: "Live" } });
    expect(s().jump).toEqual({ path: ROADMAP, line: 3, query: "Live" });
    const v = s().jumpVersion;
    await s().openNote(ROADMAP, { jump: { heading: "next" } });
    expect(s().jumpVersion).toBe(v + 1);
    expect(s().jump).toEqual({ path: ROADMAP, heading: "next" });
  });
});

describe("folders, moves and deletes", () => {
  it("creates a folder and starts renaming it", async () => {
    const store = await fresh();
    const path = await store.getState().createFolder();
    expect(path).toBe(`${R}/New folder`);
    expect(store.getState().renaming).toBe(path);
    expect(store.getState().tree.some((n) => n.path === path && n.kind === "dir")).toBe(true);
  });

  it("moving the open note updates every remembered path", async () => {
    const store = await fresh();
    const s = () => store.getState();
    s().saveViewState(DESIGN, { anchor: 5, head: 5, scrollTop: 120 });
    const folder = (await s().createFolder())!;
    await s().movePath(DESIGN, folder);
    const moved = `${folder}/Editor design notes.md`;
    expect(s().activePath).toBe(moved);
    expect(s().history).toEqual([moved]);
    expect(s().recent[0]).toBe(moved);
    expect(s().viewStates[moved]).toEqual({ anchor: 5, head: 5, scrollTop: 120 });
    expect(s().viewStates[DESIGN]).toBeUndefined();
    expect(s().expandedDirs[folder]).toBe(true);
    expect(await backend.readNote(moved)).toContain("# Editor design notes");
  });

  it("refuses to move a folder into itself", async () => {
    const store = await fresh();
    const s = () => store.getState();
    await s().movePath(`${R}/Projects`, `${R}/Projects`);
    await s().movePath(`${R}/Journal`, `${R}/Journal`);
    const inner = (await s().createFolder(`${R}/Projects`))!;
    await s().movePath(`${R}/Projects`, inner);
    expect(s().toasts.at(-1)?.message).toMatch(/into itself/);
    expect(s().tree.some((n) => n.path === `${R}/Projects`)).toBe(true);
  });

  it("deleting the open note lands on the most recent remaining note", async () => {
    const store = await fresh();
    const s = () => store.getState();
    await s().openNote(ROADMAP);
    await s().deletePath(ROADMAP);
    expect(s().activePath).toBe(DESIGN);
    expect(s().toasts.at(-1)?.message).toBe("Deleted “Roadmap”");
  });

  it("a delete that fails keeps the open note open, with its latest edits, and says why", async () => {
    const store = await fresh();
    const s = () => store.getState();
    const why = "It's in iCloud Drive and not fully downloaded to this Mac";
    backend.deletePath = async () => {
      throw new Error(why);
    };
    s().updateContent(`${s().content}\nTyped just now\n`);
    await s().deletePath(`${R}/Projects`);
    expect(s().activePath).toBe(DESIGN);
    expect(s().content).toContain("Typed just now");
    expect(s().dirty).toBe(false);
    expect(await backend.readNote(DESIGN)).toContain("Typed just now");
    expect(s().tree.some((n) => n.path === `${R}/Projects`)).toBe(true);
    expect(s().toasts.at(-1)).toMatchObject({ kind: "error", message: `Could not delete “Projects”. ${why}.` });
  });

  it("creates a note with a given name without entering rename mode", async () => {
    const store = await fresh();
    const path = await store.getState().createNote(undefined, "Meeting notes");
    expect(path).toBe(`${R}/Projects/Meeting notes.md`);
    expect(store.getState().activePath).toBe(path);
    expect(store.getState().renaming).toBeNull();
  });
});

describe("links follow renames and moves", () => {
  // The demo inbox links to "Projects/Roadmap.md#next".
  const INBOX = `${R}/Inbox.md`;

  it("rewrites links in other notes when a note is renamed", async () => {
    const store = await fresh();
    await store.getState().renamePath(ROADMAP, "Plan");
    expect(await backend.readNote(INBOX)).toContain("[the roadmap](Projects/Plan.md#next)");
    expect(store.getState().toasts.at(-1)?.message).toBe("Updated links in 1 note");
  });

  it("rewrites links when the open note is renamed after its title", async () => {
    const store = await fresh();
    await store.getState().openNote(ROADMAP);
    store.getState().updateContent(store.getState().content!.replace(/^# .*$/m, "# Plan"));
    await vi.advanceTimersByTimeAsync(mod.TITLE_SYNC_MS);
    expect(store.getState().activePath).toBe(`${R}/Projects/Plan.md`);
    expect(await backend.readNote(INBOX)).toContain("[the roadmap](Projects/Plan.md#next)");
  });

  it("rewrites links into a folder that moved", async () => {
    const store = await fresh();
    await store.getState().movePath(`${R}/Projects`, `${R}/Journal`);
    expect(await backend.readNote(INBOX)).toContain("[the roadmap](Journal/Projects/Roadmap.md#next)");
  });

  it("rewrites the open note's own links when it moves to another folder, keeping its edits", async () => {
    const store = await fresh();
    await store.getState().openNote(INBOX);
    store.getState().updateContent(`${store.getState().content!}\nNot saved yet\n`);
    await store.getState().movePath(INBOX, `${R}/Journal`);
    const moved = `${R}/Journal/Inbox.md`;
    expect(store.getState().activePath).toBe(moved);
    await store.getState().flushSave();
    const text = await backend.readNote(moved);
    expect(text).toContain("[the roadmap](../Projects/Roadmap.md#next)");
    expect(text).toContain("Not saved yet");
  });

  it("reports a note it can't update and still updates the others", async () => {
    const store = await fresh();
    const other = `${R}/Reading/Links.md`;
    await backend.writeNote(other, "# Links\n\n[plan](../Projects/Roadmap.md)\n");
    const read = backend.readNote.bind(backend);
    backend.readNote = async (path) => {
      if (path === INBOX) throw new Error("locked");
      return read(path);
    };
    await store.getState().renamePath(ROADMAP, "Plan");
    expect(await read(other)).toContain("[plan](../Projects/Plan.md)");
    const messages = store.getState().toasts.map((t) => t.message);
    expect(messages).toContain("Could not update links in “Inbox”");
    expect(messages).toContain("Updated links in 1 note");
  });

  it("reads only the notes that mention what moved", async () => {
    const store = await fresh();
    const read = backend.readNote.bind(backend);
    const reads: string[] = [];
    backend.readNote = async (path) => {
      reads.push(path);
      return read(path);
    };
    await store.getState().renamePath(ROADMAP, "Plan");
    expect(await read(INBOX)).toContain("[the roadmap](Projects/Plan.md#next)");
    // The inbox links to it, and the renamed note itself was retitled; nothing else.
    expect([...new Set(reads)].sort()).toEqual([`${R}/Projects/Plan.md`, INBOX].sort());
  });

  it("writes nothing else when no link leads to what moved", async () => {
    const store = await fresh();
    backend.writes = [];
    await store.getState().renamePath(`${R}/Journal/2026-11-03.md`, "Monday");
    // Only the renamed note's own heading, which followed its new name.
    expect(backend.writes.map(([path]) => path)).toEqual([`${R}/Journal/Monday.md`]);
    expect(store.getState().toasts.some((t) => t.message.startsWith("Updated links"))).toBe(false);
  });
});

describe("toasts and confirmation", () => {
  it("toasts dismiss themselves and play an exit before disappearing", async () => {
    const store = await fresh();
    const s = () => store.getState();
    s().pushToast("Hello");
    expect(s().toasts.map((t) => t.message)).toEqual(["Hello"]);
    vi.advanceTimersByTime(mod.TOAST_MS.info);
    expect(s().toasts[0].leaving).toBe(true);
    vi.advanceTimersByTime(mod.TOAST_EXIT_MS);
    expect(s().toasts).toEqual([]);
  });

  it("askConfirm resolves with the user's answer", async () => {
    const store = await fresh();
    const s = () => store.getState();
    const yes = s().askConfirm({ title: "Sure?" });
    expect(s().confirmRequest?.title).toBe("Sure?");
    s().resolveConfirm(true);
    await expect(yes).resolves.toBe(true);
    expect(s().confirmRequest).toBeNull();
    const no = s().askConfirm({ title: "Again?" });
    s().resolveConfirm(false);
    await expect(no).resolves.toBe(false);
  });
});

describe("appearance settings", () => {
  it("clamps text size and sidebar width, and persists them", async () => {
    const store = await fresh();
    const s = () => store.getState();
    s().setFontSize(40);
    expect(s().fontSize).toBe(mod.FONT_SIZE_MAX);
    s().bumpFontSize(-100);
    expect(s().fontSize).toBe(mod.FONT_SIZE_MIN);
    s().setSidebarWidth(10);
    expect(s().sidebarWidth).toBe(mod.SIDEBAR_WIDTH_MIN);
    s().setLineWidth("wide");
    s().setFontFamily("serif");
    s().setFocusMode(true);
    const saved = JSON.parse(localStorage.getItem("margin.settings.v1")!);
    expect(saved).toMatchObject({ fontSize: mod.FONT_SIZE_MIN, sidebarWidth: mod.SIDEBAR_WIDTH_MIN, lineWidth: "wide", fontFamily: "serif", focusMode: true });
  });

  it("starts from saved settings, correcting values out of range and ignoring unknown ones", async () => {
    vi.resetModules();
    localStorage.clear();
    localStorage.setItem(
      "margin.settings.v1",
      JSON.stringify({ fontSize: 99, sidebarWidth: 5, sortBy: "size", smartTypography: false, typewriter: true, retired: "old setting" }),
    );
    backend = new FakeBackend();
    window.__MARGIN_BACKEND__ = backend;
    mod = await import("./store");
    const s = mod.useStore.getState();
    expect(s).toMatchObject({ fontSize: mod.FONT_SIZE_MAX, sidebarWidth: mod.SIDEBAR_WIDTH_MIN, sortBy: "name", smartTypography: false, typewriter: true, titleSync: true });
    expect("retired" in s).toBe(false);
    s.setTheme("dark");
    const saved = JSON.parse(localStorage.getItem("margin.settings.v1")!);
    expect(saved).toMatchObject({ theme: "dark", smartTypography: false, typewriter: true, sortBy: "name" });
    expect(saved.retired).toBeUndefined();
  });

  it("remembers at most 100 view states, dropping the oldest", async () => {
    const store = await fresh();
    for (let i = 0; i < 105; i++) store.getState().saveViewState(`/n${i}.md`, { anchor: i, head: i, scrollTop: 0 });
    const keys = Object.keys(store.getState().viewStates);
    expect(keys).toHaveLength(100);
    expect(keys[0]).toBe("/n5.md");
  });
});

describe("responsive panels and full width", () => {
  it("decides which panels fit beside a comfortable editor", () => {
    expect(mod.panelFits(1280, true, 240)).toEqual({ sidebarFits: true, outlineFits: true });
    expect(mod.panelFits(900, true, 240)).toEqual({ sidebarFits: true, outlineFits: false });
    // With the sidebar closed there is room for the outline again.
    expect(mod.panelFits(900, false, 240)).toEqual({ sidebarFits: true, outlineFits: true });
    // Too small to dock the sidebar, and still too small for the outline.
    expect(mod.panelFits(600, true, 240)).toEqual({ sidebarFits: false, outlineFits: false });
  });

  it("toggling a panel that doesn't fit opens it as an overlay and keeps the preference", async () => {
    const store = await fresh();
    const s = () => store.getState();
    s().setFits(true, false);
    expect(mod.outlineVisible(s())).toBe(false);
    s().toggleOutline();
    expect(s().outlinePeek).toBe(true);
    expect(s().outlineOpen).toBe(true);
    expect(mod.outlineVisible(s())).toBe(true);
    s().closePeeks();
    expect(mod.outlineVisible(s())).toBe(false);
    // Becoming wide enough drops any overlay and docks per the preference.
    s().toggleOutline();
    s().setFits(true, true);
    expect(s().outlinePeek).toBe(false);
    expect(mod.outlineVisible(s())).toBe(true);
  });

  it("persists full width", async () => {
    const store = await fresh();
    store.getState().setFullWidth(true);
    expect(JSON.parse(localStorage.getItem("margin.settings.v1")!).fullWidth).toBe(true);
  });
});

describe("title and file name sync", () => {
  const typeTitle = (store: Awaited<ReturnType<typeof fresh>>, title: string) => {
    const doc = store.getState().content!;
    store.getState().updateContent(doc.replace(/^# .*$/m, `# ${title}`));
  };

  it("renames a new note after its title once typing pauses", async () => {
    const store = await fresh();
    await store.getState().createNote();
    typeTitle(store, "Meeting notes");
    expect(store.getState().activePath).toBe(`${R}/Projects/Untitled.md`);
    await vi.advanceTimersByTimeAsync(mod.TITLE_SYNC_MS);
    expect(store.getState().activePath).toBe(`${R}/Projects/Meeting notes.md`);
    expect(store.getState().history.at(-1)).toBe(`${R}/Projects/Meeting notes.md`);
  });

  it("follows later title edits while the two stay in sync", async () => {
    const store = await fresh();
    typeTitle(store, "Design notes");
    await vi.advanceTimersByTimeAsync(mod.TITLE_SYNC_MS);
    expect(store.getState().activePath).toBe(`${R}/Projects/Design notes.md`);
    typeTitle(store, "Design notes v2");
    await vi.advanceTimersByTimeAsync(mod.TITLE_SYNC_MS);
    expect(store.getState().activePath).toBe(`${R}/Projects/Design notes v2.md`);
  });

  it("leaves a deliberately different file name alone", async () => {
    const store = await fresh();
    const daily = `${R}/Templates/Daily note.md`;
    await store.getState().openNote(daily);
    typeTitle(store, "Tuesday");
    await vi.advanceTimersByTimeAsync(mod.TITLE_SYNC_MS);
    expect(store.getState().activePath).toBe(daily);
  });

  it("keeps the name while the title is empty, and avoids taking another note's name", async () => {
    const store = await fresh();
    typeTitle(store, "");
    await vi.advanceTimersByTimeAsync(mod.TITLE_SYNC_MS);
    expect(store.getState().activePath).toBe(DESIGN);
    typeTitle(store, "Roadmap");
    await vi.advanceTimersByTimeAsync(mod.TITLE_SYNC_MS);
    expect(store.getState().activePath).toBe(`${R}/Projects/Roadmap 2.md`);
  });

  it("does nothing when turned off", async () => {
    const store = await fresh();
    store.getState().setTitleSync(false);
    typeTitle(store, "Something else");
    await vi.advanceTimersByTimeAsync(mod.TITLE_SYNC_MS);
    expect(store.getState().activePath).toBe(DESIGN);
  });

  it("retitles a note that isn't open when its file is renamed", async () => {
    const store = await fresh();
    await store.getState().renamePath(ROADMAP, "Plan");
    expect(await backend.readNote(`${R}/Projects/Plan.md`)).toMatch(/^# Plan\n/);
  });

  it("finishes a pending rename when the app quits or closes right after a new title", async () => {
    const store = await fresh();
    typeTitle(store, "Design notes");
    await store.getState().finishPending();
    expect(store.getState().activePath).toBe(`${R}/Projects/Design notes.md`);
    expect(await backend.readNote(`${R}/Projects/Design notes.md`)).toMatch(/^# Design notes\n/);
    // And it keeps following the title afterwards.
    typeTitle(store, "Design notes v2");
    await vi.advanceTimersByTimeAsync(mod.TITLE_SYNC_MS);
    expect(store.getState().activePath).toBe(`${R}/Projects/Design notes v2.md`);
  });

  it("finishes a pending rename before switching notes", async () => {
    const store = await fresh();
    typeTitle(store, "Quick switch");
    await store.getState().openNote(ROADMAP);
    expect(store.getState().tree.some((n) => n.children?.some((c) => c.name === "Quick switch.md"))).toBe(true);
  });
});

describe("images", () => {
  const png = (name: string, size = 3) => new File([new Uint8Array(size)], name, { type: "image/png" });

  it("saves images to the attachments folder and links them relative to the note", async () => {
    const store = await fresh();
    await store.getState().openNote(DESIGN);
    const snippets = await store.getState().saveImages([png("Sunset photo.png"), png("image.png")]);
    expect(snippets[0]).toBe("![Sunset photo](../attachments/Sunset%20photo.png)");
    expect(snippets[1]).toMatch(/^!\[\]\(\.\.\/attachments\/Pasted%20image%20\d{4}-\d\d-\d\d%20at%20\d\d\.\d\d\.\d\d\.png\)$/);
    // The link resolves to the saved image.
    const src = "../attachments/Sunset%20photo.png";
    expect(backend.resolveAsset(DESIGN, src)).not.toBe(src);
  });

  it("links from a note at the vault root without ../", async () => {
    const store = await fresh();
    await store.getState().openNote(`${R}/Inbox.md`);
    expect(await store.getState().saveImages([png("a.png")])).toEqual(["![a](attachments/a.png)"]);
  });

  it("skips files that aren't images, and refuses ones that are too large", async () => {
    const store = await fresh();
    await store.getState().openNote(DESIGN);
    const huge = png("huge.png");
    Object.defineProperty(huge, "size", { value: 200 * 1024 * 1024 });
    const pdf = new File([new Uint8Array(1)], "notes.pdf", { type: "application/pdf" });
    expect(await store.getState().saveImages([pdf, huge])).toEqual([]);
    expect(store.getState().toasts.map((t) => t.message)).toEqual(["huge.png is too large to add (over 100 MB)."]);
  });

  it("needs an open note", async () => {
    const store = await fresh();
    store.setState({ activePath: null });
    expect(await store.getState().saveImages([png("a.png")])).toEqual([]);
  });
});

describe("attachments", () => {
  const png = (name: string) => new File([new Uint8Array([137, 80, 78, 71, 1, 2, 3])], name, { type: "image/png" });

  it("finds which notes use each image, counting what's typed but not yet saved", async () => {
    const store = await fresh();
    const [used, gone] = await store.getState().saveImages([png("used.png"), png("gone.png")]);
    store.getState().updateContent(`# Editor design notes\n\n${used}\n`);
    const scan = (await store.getState().scanAttachments())!;
    expect(scan.images.map((i) => i.path)).toEqual([`${R}/attachments/gone.png`, `${R}/attachments/used.png`]);
    expect(scan.images[0].size).toBe(7);
    expect(scan.usage.get(`${R}/attachments/used.png`)).toEqual([{ notePath: DESIGN, line: 3 }]);
    expect(scan.usage.get(`${R}/attachments/gone.png`)).toEqual([]);
    expect(gone).toContain("gone.png");
  });

  it("counts images used only by a note inside the hidden attachments folder", async () => {
    const store = await fresh();
    await store.getState().saveImages([png("used.png")]);
    const hidden = `${R}/attachments/About.md`;
    await backend.writeNote(hidden, "![](used.png)");
    const scan = (await store.getState().scanAttachments())!;
    expect(scan.usage.get(`${R}/attachments/used.png`)).toEqual([{ notePath: hidden, line: 1 }]);
  });

  it("updates links in a note inside the hidden attachments folder when their target moves", async () => {
    const store = await fresh();
    const hidden = `${R}/attachments/About.md`;
    await backend.writeNote(hidden, "[design](../Projects/Editor%20design%20notes.md)");
    await store.getState().renamePath(DESIGN, "Design");
    await vi.waitFor(async () => expect(await backend.readNote(hidden)).toBe("[design](../Projects/Design.md)"));
  });

  it("moves images to the trash and says so", async () => {
    const store = await fresh();
    await store.getState().saveImages([png("a.png"), png("b.png")]);
    const moved = await store.getState().trashImages([`${R}/attachments/a.png`, `${R}/attachments/b.png`]);
    expect(moved).toHaveLength(2);
    expect(await backend.listImages(R)).toEqual([]);
    expect(store.getState().toasts.at(-1)?.message).toBe("Deleted 2 images");
  });

  it("says which image couldn't be moved, and why", async () => {
    const store = await fresh();
    await store.getState().saveImages([png("a.png")]);
    backend.deletePath = async () => {
      throw new Error("Not authorized to send Apple events to Finder.");
    };
    expect(await store.getState().trashImages([`${R}/attachments/a.png`])).toEqual([]);
    expect(store.getState().toasts.at(-1)?.message).toBe("Could not delete “a.png”. Not authorized to send Apple events to Finder.");
  });
});

describe("PDFs", () => {
  const pdf = new Uint8Array([37, 80, 68, 70]);

  it("lists PDFs and opens one without reading it as text, clearing the note's outline", async () => {
    const store = await fresh();
    const path = await backend.saveAttachment(`${R}/Reading`, "Paper.pdf", pdf);
    await store.getState().refreshTree();
    expect(flattenFiles(store.getState().tree).map((f) => f.name)).toContain("Paper.pdf");
    await store.getState().openNote(path);
    expect(store.getState()).toMatchObject({ activePath: path, content: null, headings: [], wordCount: 0, dirty: false });
    // Nothing to save, and nothing written over the PDF.
    await store.getState().flushSave();
    expect(backend.writes).toEqual([]);
  });

  it("keeps .pdf when renamed without it, and reloads when another app changes it", async () => {
    const store = await fresh();
    const path = await backend.saveAttachment(`${R}/Reading`, "Paper.pdf", pdf);
    await store.getState().refreshTree();
    await store.getState().openNote(path);
    await store.getState().renamePath(path, "Renamed");
    expect(store.getState().activePath).toBe(`${R}/Reading/Renamed.pdf`);
    const before = store.getState().contentVersion;
    backend.fire({ kind: "modify", paths: [`${R}/Reading/Renamed.pdf`] });
    await vi.advanceTimersByTimeAsync(10);
    expect(store.getState().contentVersion).toBe(before + 1);
    expect(store.getState().toasts).toEqual([]);
  });

  it("steps the zoom through its levels and back to fitting the width", async () => {
    const store = await fresh();
    store.getState().zoomPdf(1);
    expect(store.getState().pdfZoom).toBe(1.1);
    store.getState().zoomPdf(-1);
    store.getState().zoomPdf(-1);
    expect(store.getState().pdfZoom).toBe(0.9);
    for (let i = 0; i < 20; i++) store.getState().zoomPdf(-1);
    expect(store.getState().pdfZoom).toBe(mod.PDF_ZOOM_STEPS[0]);
    store.getState().zoomPdf(0);
    expect(store.getState().pdfZoom).toBe(1);
  });

  it("leaves PDFs out when working out which images are used", async () => {
    const store = await fresh();
    await backend.saveAttachment(`${R}/Reading`, "Paper.pdf", pdf);
    await store.getState().refreshTree();
    await expect(store.getState().scanAttachments()).resolves.toBeTruthy();
  });
});

describe("vaults on the welcome screen", () => {
  it("remembers opened vaults, most recent first, without repeats", async () => {
    const store = await fresh();
    expect(store.getState().recentVaults).toEqual([R]);
    await store.getState().openVault("/Other");
    await store.getState().openVault(R);
    expect(store.getState().recentVaults).toEqual([R, "/Other"]);
    for (let i = 0; i < 10; i++) await store.getState().openVault(`/V${i}`);
    expect(store.getState().recentVaults).toHaveLength(mod.RECENT_VAULTS_MAX);
    expect(store.getState().recentVaults[0]).toBe("/V9");
  });

  it("creates a vault, opens it and starts its first note", async () => {
    const store = await fresh();
    await store.getState().createVault();
    expect(store.getState().vaultRoot).toBe("/New vault");
    expect(store.getState().activePath).toBe("/New vault/Untitled.md");
    expect(store.getState().recentVaults[0]).toBe("/New vault");
  });

  it("drops a recent vault that can no longer be opened, and says so", async () => {
    const store = await fresh();
    await store.getState().openVault("/Gone");
    await store.getState().openVault(R);
    vi.spyOn(backend, "listTree").mockRejectedValueOnce(new Error("No such folder"));
    await store.getState().openRecentVault("/Gone");
    expect(store.getState().vaultRoot).toBe(R);
    expect(store.getState().recentVaults).toEqual([R]);
    expect(store.getState().toasts.at(-1)?.message).toBe("Could not open Gone: No such folder");
  });

  it("forgets a vault on request", async () => {
    const store = await fresh();
    store.getState().forgetVault(R);
    expect(store.getState().recentVaults).toEqual([]);
  });
});
