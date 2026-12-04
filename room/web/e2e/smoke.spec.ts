import { expect, test } from "@playwright/test";

test("page loads without console errors", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.goto(`/?room=smoke${Date.now()}&name=Ana&test=1`);
  await expect(page.getByTestId("canvas")).toBeVisible();
  await expect(page.getByTestId("phase").getByRole("button", { name: "diverge" })).toHaveAttribute("aria-pressed", "true");
  await page.screenshot({ path: "test-results/smoke.png" });
  expect(errors).toEqual([]);
});
