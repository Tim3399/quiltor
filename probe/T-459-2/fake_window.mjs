// NEVER MERGE: the browser half of fake_webview.py (one JSON command per line).
import { createRequire } from "node:module";
import { createInterface } from "node:readline";

const { chromium } = createRequire(`${process.cwd()}/`)("playwright-core");
const browser = await chromium.launch();
const context = await browser.newContext();
const pages = new Map();
let next = 0;

const commands = {
  async open({ url, clear, frames }) {
    if (clear) await context.clearCookies();
    const page = await context.newPage();
    if (!frames) await page.addInitScript(() => (window.requestAnimationFrame = () => 0));
    const number = ++next;
    pages.set(number, page);
    await page.goto(url);
    return number;
  },
  evaluate: ({ page, script }) => pages.get(page).evaluate(script),
  pdf: ({ page, target, width, height }) =>
    pages
      .get(page)
      .pdf({ path: target, width: `${width}in`, height: `${height}in`, printBackground: true })
      .then(() => true),
  close: ({ page }) => pages.get(page).close(),
};

for await (const line of createInterface({ input: process.stdin })) {
  const { id, command, ...fields } = JSON.parse(line);
  commands[command](fields).then(
    (value) => console.log(JSON.stringify({ id, value: value ?? null })),
    (error) => console.log(JSON.stringify({ id, error: String(error) })),
  );
}
await browser.close();
