import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __setLastKeyForTest, hasMenuHandler, isEchoOfHandledKey, quitAfterSaving, runMenuCommand } from "./menuBridge";
import { useStore } from "./store";
import { NO_TABS, newTab } from "./tabs";

const menuSource = readFileSync(resolve(process.cwd(), "src-tauri/src/menu.rs"), "utf8");
// Every custom item is an ("id", "Label", ...) tuple; rustfmt may wrap it across lines.
const menuIds = [...menuSource.matchAll(/"([a-z]+\.[a-zA-Z0-9]+)",\s*"/g)].map((m) => m[1]);

afterEach(() => {
  __setLastKeyForTest(null);
  vi.restoreAllMocks();
});

describe("menu bridge", () => {
  it("reads the menu ids from the Rust menu", () => {
    expect(menuIds.length).toBeGreaterThan(30);
    expect(menuIds).toContain("format.bold");
    expect(menuIds).toContain("nav.back");
  });

  it("has a frontend handler for every native menu item", () => {
    const missing = menuIds.filter((id) => !hasMenuHandler(id));
    expect(missing).toEqual([]);
  });

  it("quits only after the open note's pending work is done, and says it is saving first", async () => {
    const steps: string[] = [];
    vi.spyOn(useStore.getState(), "finishPending").mockImplementation(async () => {
      steps.push("finish");
      return true;
    });
    await quitAfterSaving(async (command) => {
      steps.push(command);
    });
    expect(steps).toEqual(["quit_saving", "finish", "quit_app"]);
  });

  it("still quits when saving fails", async () => {
    vi.spyOn(useStore.getState(), "finishPending").mockRejectedValue(new Error("disk full"));
    const commands: string[] = [];
    await expect(quitAfterSaving(async (command) => void commands.push(command))).rejects.toThrow("disk full");
    expect(commands).toEqual(["quit_saving", "quit_app"]);
  });

  it("runs app commands from menu ids", () => {
    const toggle = vi.spyOn(useStore.getState(), "toggleSidebar");
    expect(runMenuCommand("view.sidebar")).toBe(true);
    expect(toggle).toHaveBeenCalledOnce();
    expect(runMenuCommand("help.shortcuts")).toBe(true);
    expect(useStore.getState().paletteOpen).toBe(true);
    expect(useStore.getState().paletteSeed).toBe(">");
  });

  it("closes the tab in front, and only the window once one tab is left", () => {
    const [first, second] = ["/v/A.md", "/v/B.md"].map(newTab);
    const closeTab = vi.spyOn(useStore.getState(), "closeTab").mockResolvedValue();
    useStore.setState({ tabs: [first, second], activeTab: second.id });
    expect(runMenuCommand("tab.close")).toBe(true);
    expect(closeTab).toHaveBeenCalledExactlyOnceWith(second.id);
    // There's no window to close outside the desktop app.
    useStore.setState({ tabs: [first], activeTab: first.id });
    expect(runMenuCommand("tab.close")).toBe(false);
    expect(closeTab).toHaveBeenCalledOnce();
    useStore.setState(NO_TABS);
  });

  it("ignores the menu echo of a keystroke the page already handled", () => {
    const handled = new KeyboardEvent("keydown", { key: "b", metaKey: true, cancelable: true });
    handled.preventDefault();
    __setLastKeyForTest(handled);
    expect(isEchoOfHandledKey()).toBe(true);
    expect(runMenuCommand("view.sidebar")).toBe(false);

    // A keystroke the page did not handle lets the menu act.
    __setLastKeyForTest(new KeyboardEvent("keydown", { key: "b", metaKey: true, cancelable: true }));
    expect(isEchoOfHandledKey()).toBe(false);

    // So does a click long after any keystroke.
    __setLastKeyForTest(handled, performance.now() - 1000);
    expect(isEchoOfHandledKey()).toBe(false);
  });
});
