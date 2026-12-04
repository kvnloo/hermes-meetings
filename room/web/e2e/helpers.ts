import { expect, type BrowserContext, type Page } from "@playwright/test";

export const uniq = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

export async function openTab(ctx: BrowserContext, room: string, name: string, extra = ""): Promise<Page> {
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.error(`[${name}] pageerror`, e));
  await page.goto(`/?room=${room}&name=${name}&peer=${name.toLowerCase()}&test=1${extra}`);
  await expect(page.getByTestId("canvas")).toBeVisible();
  await page.waitForFunction(() => !!(window as any).__room);
  return page;
}

/** Evaluate against window.__room (test hooks exposed with ?test=1). */
export function R<T>(page: Page, fn: (r: any, arg: any) => T, arg?: unknown): Promise<T> {
  return page.evaluate(([src, a]) => {
    const f = new Function("r", "arg", `return (${src})(r, arg)`);
    return f((window as any).__room, a);
  }, [fn.toString(), arg] as const) as Promise<T>;
}

export const card = (page: Page, id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);
export const cardsOfType = (page: Page, type: string) => page.locator(`.react-flow__node .card[data-card-type="${type}"]`);

/** Create a human card through the model as this tab's user. */
export function createCard(page: Page, init: Record<string, unknown>): Promise<string> {
  return R(page, (r, init) => r.room.create(r.me, init).id, init);
}
