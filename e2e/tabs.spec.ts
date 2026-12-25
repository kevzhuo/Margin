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

test.describe("dragging a tab", () => {
  /** Press the middle of a tab and move it `by` pixels, still holding it. */
  async function dragTab(page: Page, name: string, by: number) {
    const box = (await tab(page, name).boundingBox())!;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + by, y, { steps: 8 });
  }
  /** The distance from one tab to the next. */
  const step = async (page: Page) => {
    const [first, second] = await Promise.all([0, 1].map((i) => page.locator(".tab").nth(i).boundingBox()));
    return second!.x - first!.x;
  };

  test("changes the order, leaves the open note as it is, and lasts through a reload", async ({ page }) => {
    await openInNewTab(page, "Roadmap");
    await openInNewTab(page, "Inbox");
    const width = await step(page);

    // One in the background, to the end. The others make room before it's dropped.
    await dragTab(page, "Editor design notes", 2 * width);
    await expect(tab(page, "Editor design notes")).toHaveClass(/dragged/);
    const start = (await page.locator(".tabs").boundingBox())!.x;
    await expect.poll(async () => Math.round((await tab(page, "Roadmap").boundingBox())!.x - start)).toBe(0);
    expect(await titles(page)).toEqual(["Editor design notes", "Roadmap", "Inbox"]);
    await page.mouse.up();
    expect(await titles(page)).toEqual(["Roadmap", "Inbox", "Editor design notes"]);
    await expect(page.locator(".dragged, .dragging")).toHaveCount(0);
    await expect(tab(page, "Inbox")).toHaveClass(/active/);
    await expect(page.locator(".cm-content")).toBeFocused();

    // The one in front, back by one, from less than a full tab away.
    await dragTab(page, "Inbox", -0.6 * width);
    await page.mouse.up();
    expect(await titles(page)).toEqual(["Inbox", "Roadmap", "Editor design notes"]);
    expect(await activePath(page)).toMatch(/Inbox\.md$/);

    // A click right after a drag is a click again, with the mouse or the keyboard.
    await tab(page, "Roadmap").click();
    await expect(tab(page, "Roadmap")).toHaveClass(/active/);
    await dragTab(page, "Roadmap", width);
    await page.mouse.up();
    await tab(page, "Inbox").locator(".tab-open").focus();
    await page.keyboard.press("Enter");
    await expect(tab(page, "Inbox")).toHaveClass(/active/);

    await page.reload();
    await page.waitForSelector('.app[data-ready="true"]');
    expect(await titles(page)).toEqual(["Inbox", "Editor design notes", "Roadmap"]);
  });

  test("does nothing for a short move, a press on Close, or after Escape", async ({ page }) => {
    await openInNewTab(page, "Roadmap");
    await openInNewTab(page, "Inbox");
    const order = await titles(page);
    const width = await step(page);

    await dragTab(page, "Roadmap", 0.3 * width);
    await page.mouse.up();
    expect(await titles(page)).toEqual(order);
    await expect(tab(page, "Inbox")).toHaveClass(/active/);

    await dragTab(page, "Roadmap", -width);
    await page.keyboard.press("Escape");
    await expect(page.locator(".dragged")).toHaveCount(0);
    await page.mouse.move(400, 300);
    await page.mouse.up();
    expect(await titles(page)).toEqual(order);
    await expect(tab(page, "Inbox")).toHaveClass(/active/);

    const close = (await page.getByRole("button", { name: "Close Inbox" }).boundingBox())!;
    await page.mouse.move(close.x + 9, close.y + 9);
    await page.mouse.down();
    await page.mouse.move(close.x - width, close.y + 9, { steps: 5 });
    await expect(page.locator(".dragged")).toHaveCount(0);
    await page.mouse.up();
    expect(await titles(page)).toEqual(order);

    // A press that moves a little is still a click.
    await dragTab(page, "Roadmap", 2);
    await page.mouse.up();
    await expect(tab(page, "Roadmap")).toHaveClass(/active/);
  });

  test("scrolls to places out of view, and stays there", async ({ page }) => {
    await page.setViewportSize({ width: 760, height: 600 });
    for (const name of ["Roadmap", "Inbox", "2026-11-03", "2026-11-04", "Reading list"]) await openInNewTab(page, name);
    const strip = page.locator(".tabs");
    expect(await strip.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);

    // From behind the tab in front to the start, which leaves the one in front out of view.
    await tab(page, "2026-11-04").click();
    await expect(tab(page, "2026-11-04")).toHaveClass(/active/);
    await dragTab(page, "Reading list", -600);
    await expect.poll(() => strip.evaluate((el) => el.scrollLeft)).toBe(0);
    await page.mouse.up();
    expect(await titles(page)).toEqual(["Reading list", "Editor design notes", "Roadmap", "Inbox", "2026-11-03", "2026-11-04"]);
    expect(await strip.evaluate((el) => el.scrollLeft)).toBe(0);
    await expect(tab(page, "2026-11-04")).toHaveClass(/active/);
  });

  test("closing it by shortcut mid-drag is safe", async ({ page }) => {
    await openInNewTab(page, "Roadmap");
    await openInNewTab(page, "Inbox");
    await dragTab(page, "Inbox", -100);
    await page.keyboard.press("ControlOrMeta+w");
    await expect(page.locator(".tab")).toHaveCount(2);
    // The others go back to their places before the pointer moves again.
    await expect(page.locator(".dragging")).toHaveCount(0);
    await page.mouse.move(600, 25);
    await page.mouse.up();
    expect(await titles(page)).toEqual(["Editor design notes", "Roadmap"]);
  });
});

test("the command palette moves the tab in front", async ({ page }) => {
  await openInNewTab(page, "Roadmap");
  const run = async (command: string) => {
    await page.keyboard.press("ControlOrMeta+Shift+p");
    await page.keyboard.type(command);
    await expect(page.locator(".palette-item.on .palette-title")).toHaveText(command);
    await page.keyboard.press("Enter");
  };
  await run("Move tab left");
  expect(await titles(page)).toEqual(["Roadmap", "Editor design notes"]);
  await run("Move tab right");
  expect(await titles(page)).toEqual(["Editor design notes", "Roadmap"]);
  await expect(tab(page, "Roadmap")).toHaveClass(/active/);

  // There's nowhere further right to go.
  await page.keyboard.press("ControlOrMeta+Shift+p");
  await page.keyboard.type("Move tab");
  await expect(page.locator(".palette-title", { hasText: "Move tab left" })).toBeVisible();
  await expect(page.locator(".palette-title", { hasText: "Move tab right" })).toHaveCount(0);
});
