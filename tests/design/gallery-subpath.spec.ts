import { expect, type Locator, type Page, test } from "@playwright/test";

// The static gallery is published below a folder of another site (T-532), so every link has to
// stay below the path the page was loaded from. The dev server answers an unknown folder with
// the gallery's index.html, which stands in for such a host.
const subpath = "/komponenten/";

async function follow(page: Page, link: Locator, search: string) {
  await link.click();
  await expect.poll(() => new URL(page.url()).search).toBe(search);
  expect(new URL(page.url()).pathname).toBe(subpath);
}

test("story and theme links stay below the path the gallery is served from", async ({ page }) => {
  await page.goto(`${subpath}?theme=light`);
  const themeNav = page.getByRole("navigation", { name: "Theme" });
  await follow(page, themeNav.getByRole("link", { name: "Dark" }), "?theme=dark");
  await follow(page, themeNav.getByRole("link", { name: "Light" }), "?theme=light");

  const storyLink = page.locator('[data-design-story-link="Chip/LongWrappingList"]');
  const story = "?story=Chip%2FLongWrappingList";
  await follow(page, storyLink, `${story}&theme=light`);

  const header = page.locator(".design-story-header");
  await follow(page, header.getByRole("link", { name: "dark" }), `${story}&theme=dark`);
  await follow(page, header.getByRole("link", { name: "Katalog" }), "?theme=dark");
});

test("the unknown-story page leads back to the catalog below the same path", async ({ page }) => {
  await page.goto(`${subpath}?story=Missing&theme=dark`);
  await follow(page, page.getByRole("link", { name: "Zum Katalog" }), "?theme=dark");
});
