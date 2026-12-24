import type { Page } from "@playwright/test";
import { activePath, addPdf, blurEditor, caretPos, docText, expect, lineWithText, openApp, test } from "./helpers";

test.beforeEach(async ({ page }) => {
  await openApp(page);
});

const treeRow = (page: Page, name: string) => page.locator('.tree-row[data-kind="file"]', { hasText: name });
const tab = (page: Page, name: string) => page.locator(".tab", { hasText: name });
const titles = (page: Page) => page.locator(".tab-title").allTextContents();

/** Open a note from the sidebar in a tab of its own. */
async function openInNewTab(page: Page, name: string) {
  await treeRow(page, name).click({ modifiers: ["ControlOrMeta"] });
  await expect(tab(page, name)).toHaveClass(/active/);
}

/** The document line at the top of the editor. */
const topLine = (page: Page) =>
  page.evaluate(() => {
    const view = window.__margin!.store.getState().editor!;
    const box = view.scrollDOM.getBoundingClientRect();
    return view.state.doc.lineAt(view.posAtCoords({ x: box.left + box.width / 2, y: box.top + 40 }, false)).number;
  });

test("one note shows the breadcrumb; a second tab brings the tabs, and closing it takes them away", async ({ page }) => {
  await treeRow(page, "Roadmap").click();
  await expect(page.locator(".crumb.current")).toHaveText("Roadmap");
  await expect(page.locator(".tabs")).toHaveCount(0);

  await openInNewTab(page, "Inbox");
  await expect(page.locator(".crumbs")).toHaveCount(0);
  expect(await titles(page)).toEqual(["Roadmap", "Inbox"]);
  await expect(page).toHaveTitle("Inbox — Margin");
  await expect(page.locator(".tree-row.selected")).toHaveText("Inbox");

  await tab(page, "Roadmap").click();
  await expect.poll(() => activePath(page)).toMatch(/Roadmap\.md$/);
  await expect(tab(page, "Roadmap").locator(".tab-open")).toHaveAttribute("aria-current", "page");

  // A plain click on a note that's open goes to its tab.
  await treeRow(page, "Inbox").click();
  await expect(tab(page, "Inbox")).toHaveClass(/active/);
  expect(await titles(page)).toEqual(["Roadmap", "Inbox"]);

  await page.getByRole("button", { name: "Close Inbox" }).click();
  await expect(page.locator(".tabs")).toHaveCount(0);
  await expect(page.locator(".crumb.current")).toHaveText("Roadmap");
});

test("switching tabs keeps each note's undo history, caret and focus", async ({ page }) => {
  await page.locator(".cm-content").click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("Typed first");
  const caret = await caretPos(page);
  await openInNewTab(page, "Roadmap");
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("Typed second");

  await page.keyboard.press("Control+Tab");
  await expect(tab(page, "Editor design notes")).toHaveClass(/active/);
  await expect(page.locator(".cm-content")).toBeFocused();
  expect(await caretPos(page)).toBe(caret);
  expect(await docText(page)).toContain("Typed first");
  await page.keyboard.press("ControlOrMeta+z");
  expect(await docText(page)).not.toContain("Typed first");

  await page.keyboard.press("Control+Shift+Tab");
  await expect(tab(page, "Roadmap")).toHaveClass(/active/);
  await expect(page.locator(".cm-content")).toBeFocused();
  expect(await docText(page)).toContain("Typed second");
  await page.keyboard.press("ControlOrMeta+z");
  expect(await docText(page)).not.toContain("Typed second");
});

test("a long note comes back scrolled to the same line, from a note or a PDF", async ({ page }) => {
  // Paragraphs of different heights: lines that were never on screen only have a guessed height.
  await page.evaluate(async () => {
    const words = "Some words that wrap over several lines once the paragraph is long enough. ";
    const text = Array.from({ length: 300 }, (_, i) => `${i % 7 ? "" : `## Section ${i}\n\n`}${words.repeat(1 + ((i * 7) % 9))}\n`).join("\n");
    const s = window.__margin!.store.getState();
    await s.createNote(undefined, "Long");
    const view = window.__margin!.store.getState().editor!;
    view.dispatch({ changes: { from: view.state.doc.length, insert: text } });
  });
  await addPdf(page, "/Demo Vault", "Paper.pdf", ["One", "Two"]);
  await openInNewTab(page, "Paper");
  await expect(page.locator(".pdf-page").first()).toBeVisible();
  await tab(page, "Long").click();
  await expect(page.locator(".cm-content")).toBeFocused();

  await page.locator(".cm-scroller").evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
  const editor = (await page.locator(".cm-scroller").boundingBox())!;
  await page.mouse.move(editor.x + editor.width / 2, editor.y + editor.height / 2);
  for (let i = 0; i < 5; i++) {
    await page.mouse.wheel(0, 200);
    await page.waitForTimeout(40);
  }
  const line = await topLine(page);
  expect(line).toBeGreaterThan(200);

  await openInNewTab(page, "Inbox");
  await tab(page, "Long").click();
  await expect.poll(() => activePath(page)).toMatch(/Long\.md$/);
  await expect.poll(() => topLine(page)).toBe(line);

  // Cycling past it, faster than it can be drawn, doesn't lose the place.
  await page.evaluate(async () => {
    const s = window.__margin!.store.getState();
    for (let i = 0; i < 2 * s.tabs.length; i++) await s.cycleTab(1);
  });
  await expect(tab(page, "Long")).toHaveClass(/active/);
  await expect.poll(() => topLine(page)).toBe(line);

  await tab(page, "Paper").click();
  await expect(page.locator(".pdf-page").first()).toBeVisible();
  await tab(page, "Long").click();
  await expect(page.locator(".cm-content")).toBeVisible();
  await expect.poll(() => topLine(page)).toBe(line);
});

test("shortcuts open, cycle and close tabs", async ({ page }) => {
  await page.keyboard.press("ControlOrMeta+t");
  const palette = page.getByRole("dialog", { name: "Quick switcher" });
  await expect(palette.getByRole("textbox")).toHaveAttribute("placeholder", "Open a note in a new tab");
  await page.keyboard.type("Roadmap");
  await expect(palette.locator(".palette-item.on .palette-title")).toHaveText("Roadmap");
  await page.keyboard.press("Enter");
  await expect(tab(page, "Roadmap")).toHaveClass(/active/);

  // In the ordinary switcher, Mod+Enter does the same.
  await page.keyboard.press("ControlOrMeta+p");
  await page.keyboard.type("Inbox");
  await expect(palette.locator(".palette-item.on .palette-title")).toHaveText("Inbox");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(tab(page, "Inbox")).toHaveClass(/active/);
  expect(await titles(page)).toEqual(["Editor design notes", "Roadmap", "Inbox"]);

  // Round the end, then back.
  await page.keyboard.press("Control+Tab");
  await expect(tab(page, "Editor design notes")).toHaveClass(/active/);
  await page.keyboard.press("Control+Shift+Tab");
  await expect(tab(page, "Inbox")).toHaveClass(/active/);

  await page.keyboard.press("ControlOrMeta+w");
  await expect(tab(page, "Roadmap")).toHaveClass(/active/);
  expect(await titles(page)).toEqual(["Editor design notes", "Roadmap"]);
});

test("links open in a new tab with Mod held, and right-clicking one stays put", async ({ page }) => {
  await treeRow(page, "Inbox").click();
  await expect.poll(() => activePath(page)).toMatch(/Inbox\.md$/);
  await blurEditor(page);
  const link = lineWithText(page, "Next up").locator(".cm-md-link");
  await link.click({ button: "right" });
  await page.waitForTimeout(200);
  expect(await activePath(page)).toMatch(/Inbox\.md$/);

  await blurEditor(page);
  await link.click({ modifiers: ["ControlOrMeta"] });
  await expect(tab(page, "Roadmap")).toHaveClass(/active/);
  expect(await titles(page)).toEqual(["Inbox", "Roadmap"]);
  const next = await page.evaluate(() => window.__margin!.store.getState().editor!.state.doc.toString().indexOf("## Next"));
  await expect.poll(() => caretPos(page)).toBe(next);
});

test("the sidebar menu opens a note in a new tab, and a middle click closes one", async ({ page }) => {
  await treeRow(page, "Roadmap").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open in new tab" }).click();
  await expect(tab(page, "Roadmap")).toHaveClass(/active/);
  await tab(page, "Editor design notes").click({ button: "middle" });
  await expect(page.locator(".tabs")).toHaveCount(0);
  await expect(page.locator(".crumb.current")).toHaveText("Roadmap");
});

test("tabs come back after a reload, follow renames, and name the folder of notes that share a name", async ({ page }) => {
  await openInNewTab(page, "Roadmap");
  await openInNewTab(page, "Inbox");
  await tab(page, "Roadmap").click();
  await expect(tab(page, "Roadmap")).toHaveClass(/active/);
  await page.reload();
  await page.waitForSelector('.app[data-ready="true"]');
  expect(await titles(page)).toEqual(["Editor design notes", "Roadmap", "Inbox"]);
  await expect(tab(page, "Roadmap")).toHaveClass(/active/);
  await expect(page.locator(".tab-folder")).toHaveCount(0);

  await treeRow(page, "Inbox").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await page.locator(".rename-input").fill("Roadmap");
  await page.locator(".rename-input").press("Enter");
  await expect(page.locator(".tab-folder")).toHaveText(["Projects", "Demo Vault"]);
  expect(await titles(page)).toEqual(["Editor design notes", "Roadmap", "Roadmap"]);
});

test("with more tabs than fit, the one in front is always in view", async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 600 });
  for (const name of ["Roadmap", "Inbox", "2026-11-03", "2026-11-04", "Reading list", "Daily note"]) await openInNewTab(page, name);
  const inView = (name: string) =>
    tab(page, name).evaluate((el) => {
      const box = el.getBoundingClientRect();
      const strip = el.parentElement!.getBoundingClientRect();
      return box.left >= strip.left - 1 && box.right <= strip.right + 1;
    });
  await expect.poll(() => inView("Daily note")).toBe(true);
  await page.keyboard.press("Control+Tab");
  await expect(tab(page, "Editor design notes")).toHaveClass(/active/);
  await expect.poll(() => inView("Editor design notes")).toBe(true);
  // The buttons beside the tabs keep their place.
  await expect(page.getByRole("button", { name: "New tab" })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "Toggle outline panel" })).toBeInViewport({ ratio: 1 });
});

test("a note that can't be saved isn't left without asking", async ({ page }) => {
  await openInNewTab(page, "Roadmap");
  await page.evaluate(() => {
    window.__margin!.store.getState().backend!.writeNote = async () => {
      throw new Error("disk full");
    };
  });
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type("Not to be lost");
  await tab(page, "Editor design notes").click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Leave “Roadmap” without saving?");
  // A stray Return keeps the note.
  await expect(dialog.getByRole("button", { name: "Stay" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
  await expect(tab(page, "Roadmap")).toHaveClass(/active/);
  expect(await docText(page)).toContain("Not to be lost");
});
