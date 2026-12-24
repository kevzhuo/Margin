import { afterEach, describe, expect, it, vi } from "vitest";
import { formatShortcut, matchesShortcut, modPressed } from "./appCommands";

const key = (init: KeyboardEventInit) => new KeyboardEvent("keydown", init);

describe("shortcuts (non-Mac)", () => {
  it("matches Mod as Ctrl and requires exact modifiers", () => {
    expect(matchesShortcut(key({ key: "p", ctrlKey: true }), "Mod+P")).toBe(true);
    expect(matchesShortcut(key({ key: "P", ctrlKey: true, shiftKey: true }), "Mod+P")).toBe(false);
    expect(matchesShortcut(key({ key: "P", ctrlKey: true, shiftKey: true }), "Mod+Shift+P")).toBe(true);
    expect(matchesShortcut(key({ key: "p" }), "Mod+P")).toBe(false);
  });

  it("matches symbol keys by code so Shift does not change them", () => {
    expect(matchesShortcut(key({ key: "|", code: "Backslash", ctrlKey: true, shiftKey: true }), "Mod+Shift+\\")).toBe(true);
    expect(matchesShortcut(key({ key: "=", code: "Equal", ctrlKey: true }), "Mod+=")).toBe(true);
    expect(matchesShortcut(key({ key: "[", code: "BracketLeft", ctrlKey: true }), "Mod+[")).toBe(true);
  });

  it("matches function keys only without modifiers", () => {
    expect(matchesShortcut(key({ key: "F8" }), "F8")).toBe(true);
    expect(matchesShortcut(key({ key: "F8", ctrlKey: true }), "F8")).toBe(false);
  });

  it("matches Ctrl by name, which is the same key as Mod here", () => {
    expect(matchesShortcut(key({ key: "Tab", ctrlKey: true }), "Ctrl+Tab")).toBe(true);
    expect(matchesShortcut(key({ key: "Tab", ctrlKey: true, shiftKey: true }), "Ctrl+Tab")).toBe(false);
    expect(matchesShortcut(key({ key: "Tab", ctrlKey: true, shiftKey: true }), "Ctrl+Shift+Tab")).toBe(true);
    expect(matchesShortcut(key({ key: "Tab" }), "Ctrl+Tab")).toBe(false);
    // What the Linux webview sends for Shift+Tab.
    expect(matchesShortcut(key({ key: "Unidentified", code: "Tab", ctrlKey: true, shiftKey: true }), "Ctrl+Shift+Tab")).toBe(true);
    expect(modPressed(key({ ctrlKey: true }))).toBe(true);
    expect(modPressed(key({ metaKey: true }))).toBe(false);
  });

  it("formats shortcuts for display", () => {
    expect(formatShortcut("Mod+Shift+P")).toBe("Ctrl+Shift+P");
    expect(formatShortcut("F2")).toBe("F2");
  });
});

describe("shortcuts (Mac)", () => {
  const onMac = () => vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps Command and Ctrl apart", () => {
    onMac();
    expect(matchesShortcut(key({ key: "w", metaKey: true }), "Mod+W")).toBe(true);
    expect(matchesShortcut(key({ key: "w", ctrlKey: true }), "Mod+W")).toBe(false);
    expect(matchesShortcut(key({ key: "Tab", ctrlKey: true }), "Ctrl+Tab")).toBe(true);
    expect(matchesShortcut(key({ key: "Tab", metaKey: true }), "Ctrl+Tab")).toBe(false);
    expect(matchesShortcut(key({ key: "w", metaKey: true, ctrlKey: true }), "Mod+W")).toBe(false);
    expect(modPressed(key({ metaKey: true }))).toBe(true);
    expect(modPressed(key({ ctrlKey: true }))).toBe(false);
  });

  it("formats shortcuts with symbols", () => {
    onMac();
    expect(formatShortcut("Mod+Shift+P")).toBe("⌘⇧P");
    expect(formatShortcut("Ctrl+Shift+Tab")).toBe("⌃⇧Tab");
  });
});
