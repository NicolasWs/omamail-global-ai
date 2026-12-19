// The whole-app fixture: it reaches no native module (headless, every export
// of omamail-native is a failing stand-in), and in each scene every control
// a screen reader meets has a name.
import { expect, test } from "nsh/test";
import { assertGuarded, openGuarded } from "../../testing/previewGuard";

const CONTROL = /button|link|checkbox|switch|tab|menuitem|textbox|combobox|slider/;

function unnamed(node: any, out: string[] = [], path = ""): string[] {
  if (!node) return out;
  if (node.role && CONTROL.test(node.role) && !String(node.name ?? "").trim()) out.push(path + " " + node.role);
  for (const child of node.children ?? []) unnamed(child, out, path + "/" + (child.role ?? ""));
  return out;
}

test("every scene names its controls and makes no native call", async () => {
  const { app, guard } = await openGuarded("./WholeApp.tsx", { width: 1280, height: 800, platform: "macos" });
  await app.waitFor("text:Ada Lovelace");
  const scenes: Array<[string, string[]]> = [
    ["mail", ["enter", "mod+shift+o"]],
    ["assistant", ["alt+g"]],
    ["compose", ["mod+shift+h", "c"]],
    ["calendar", ["mod+shift+h", "alt+c"]],
    ["settings", ["mod+shift+h", "mod+,"]],
  ];
  for (const [scene, keys] of scenes) {
    for (const key of keys) await app.keyboard.press(key);
    await app.wait(500);
    expect(scene + ": " + unnamed(app.accessibility()).join(", ")).toBe(scene + ": ");
  }
  await app.keyboard.press("mod+shift+h");
  await new Promise((r) => setTimeout(r, 300));
  assertGuarded(guard);
});

test("ui confirm() asks in the main window, and Cancel answers it", async () => {
  const { app, guard } = await openGuarded("./WholeApp.tsx", { width: 1280, height: 800, platform: "macos" });
  await app.waitFor("text:Ada Lovelace");
  await app.keyboard.press("mod+shift+k");
  await app.waitFor("text:Delete the synthetic draft?");
  expect(app.shows("id:confirm")).toBe(true);
  await app.press("id:confirm-cancel");
  await app.waitUntil(() => !app.shows("text:Delete the synthetic draft?"));
  assertGuarded(guard);
});

test("one column: the reader shows Back, and Back returns to the list", async () => {
  const { app, guard } = await openGuarded("./WholeApp.tsx", { width: 640, height: 800, platform: "macos" });
  await app.waitFor("text:Ada Lovelace");
  await app.keyboard.press("enter");
  await app.keyboard.press("mod+shift+o");
  await app.waitFor("id:reader-back");
  expect(app.shows("id:list-pane")).toBe(false);
  await app.press("id:reader-back");
  await app.waitUntil(() => !app.shows("id:reader-back"));
  await app.waitFor("text:Ada Lovelace");
  expect(app.shows("id:list-pane")).toBe(true);
  assertGuarded(guard);
});

test("side by side: the reader has no Back", async () => {
  const { app, guard } = await openGuarded("./WholeApp.tsx", { width: 1280, height: 800, platform: "macos" });
  await app.waitFor("text:Ada Lovelace");
  await app.keyboard.press("enter");
  await app.keyboard.press("mod+shift+o");
  await app.waitFor("text:Planning for the winter release");
  expect(app.shows("id:reader-back")).toBe(false);
  assertGuarded(guard);
});

test("the status line is 28 tall, holds the sidebar's toggle, and leaves the address to the sidebar", async () => {
  const { app, guard } = await openGuarded("./WholeApp.tsx", { width: 1280, height: 800, platform: "macos" });
  await app.waitFor("text:Ada Lovelace");
  await app.waitFor("id:status-sidebar-toggle");
  const bar = app.layout("id:status-bar")!;
  expect(Math.round(bar.height)).toBe(28);
  // The toggle sits inside the line, clear of the window's edge.
  const toggle = app.layout("id:status-sidebar-toggle")!;
  expect(toggle.y - bar.y).toBeGreaterThanOrEqual(3);
  expect(bar.y + bar.height - (toggle.y + toggle.height)).toBeGreaterThanOrEqual(3);
  // The address is the sidebar footer's, not repeated on the line.
  expect(app.shows("id:status-bar >> text:jane@example.com")).toBe(false);
  expect(app.shows("id:account-footer")).toBe(true);
  // It hides the sidebar, then shows it again.
  await app.press("id:status-sidebar-toggle");
  await app.waitUntil(() => app.accessibility("id:status-sidebar-toggle")?.name === "Show the sidebar");
  await app.press("id:status-sidebar-toggle");
  await app.waitUntil(() => app.accessibility("id:status-sidebar-toggle")?.name === "Hide the sidebar");
  // Alt+A opens the account switcher from the sidebar's footer.
  await app.keyboard.press("alt+a");
  await app.waitFor("id:account-switcher");
  assertGuarded(guard);
});


test("the header and reader AI buttons open and close the current message chat", async () => {
  const { app, guard } = await openGuarded("./WholeApp.tsx", { width: 1280, height: 800, platform: "macos" });
  await app.waitFor("text:Ada Lovelace");
  await app.keyboard.press("enter");
  await app.keyboard.press("mod+shift+o");
  await app.waitFor("text:Planning for the winter release");
  await app.waitFor("id:reader-ask-ai");
  await app.press("id:reader-ask-ai");
  await app.waitFor("id:assistant-dock");
  await app.press("id:header-ask-ai");
  await app.waitFor("id:assistant-dock", { state: "gone" });
  await app.press("id:header-ask-ai");
  await app.waitFor("id:assistant-dock");
  assertGuarded(guard);
});

test("the selection bar asks AI about every ticked message", async () => {
  const { app, guard } = await openGuarded("./WholeApp.tsx", { width: 1280, height: 800, platform: "macos" });
  await app.waitFor("text:Ada Lovelace");
  await app.keyboard.press("enter");
  await app.keyboard.press("mod+shift+o");
  await app.waitFor("text:Planning for the winter release");
  await app.keyboard.press("x");
  await app.keyboard.press("j");
  await app.keyboard.press("x");
  await app.waitFor("text:2 selected");
  await app.waitFor("id:selection-ask-ai");
  await app.press("id:selection-ask-ai");
  await app.waitFor("id:assistant-dock");
  await app.waitFor("text:AI · 2 messages");
  assertGuarded(guard);
});


test("the header AI button opens the current mailbox search scope", async () => {
  const { app, guard } = await openGuarded("./WholeApp.tsx", { width: 1280, height: 800, platform: "macos" });
  await app.waitFor("text:Ada Lovelace");
  await app.type("id:header-search", "invoice");
  await app.keyboard.press("enter");
  await app.hover("id:header-ask-ai");
  await app.press("id:header-ask-ai");
  await app.waitFor("id:assistant-dock");
  await app.waitFor("id:assistant-include-contacts");
  await app.press("id:assistant-include-contacts");
  expect(String(app.accessibility("id:assistant-include-contacts")?.checked)).toBe("true");
  expect(app.accessibility("id:assistant-title")?.name).toBe("AI · Search · invoice");
  assertGuarded(guard);
});

test("Calendar AI opens only the loaded visible-range snapshot", async () => {
  const { app, guard } = await openGuarded("./WholeApp.tsx", { width: 1280, height: 800, platform: "macos" });
  await app.waitFor("text:Ada Lovelace");
  await app.keyboard.press("mod+shift+h");
  await app.keyboard.press("alt+c");
  await app.waitFor("id:calendar-view");
  await app.waitFor("text:Design review");
  await app.waitFor("id:calendar-ask-ai");
  await app.press("id:calendar-ask-ai");
  await app.waitFor("id:assistant-dock");
  const title = String(app.accessibility("id:assistant-title")?.name ?? "");
  expect(title.startsWith("AI · Calendar · ")).toBe(true);
  expect(title).toContain(" → ");
  expect(title.endsWith(" · 8/8 events")).toBe(true);
  assertGuarded(guard);
});

test("the event composer keeps pointer and keyboard AI entry points closed", async () => {
  const { app, guard } = await openGuarded("./WholeApp.tsx", { width: 1280, height: 800, platform: "macos" });
  await app.waitFor("text:Ada Lovelace");
  await app.keyboard.press("mod+shift+h");
  await app.keyboard.press("alt+c");
  await app.waitFor("id:calendar-view");
  await app.waitFor("text:Design review");
  await app.keyboard.press("c");
  await app.waitFor("id:event-composer");
  expect(app.enabled("id:calendar-ask-ai")).toBe(false);
  if (app.shows("id:header-ask-ai")) expect(app.enabled("id:header-ask-ai")).toBe(false);
  await app.keyboard.press("alt+g");
  expect(app.shows("id:assistant-dock")).toBe(false);
  assertGuarded(guard);
});
