import { labelFindings } from "./support/label-legibility";
import { expect, test } from "./support/transient-network";

// The check of T-373 has to turn red: one page of its own with each fault, and one without.

const box = "position:absolute;white-space:nowrap;font:16px sans-serif";

const cases: [string, string, RegExp][] = [
  [
    "a truncated label",
    `<div style="${box};width:40px;overflow:hidden;text-overflow:ellipsis">Nordhafen am Meer</div>`,
    /^truncated: "Nordhafen am Meer"/,
  ],
  [
    "a label cut by its container",
    `<div style="${box};width:40px;overflow:hidden"><span>Nordhafen am Meer</span></div>`,
    /^cut: "Nordhafen am Meer" in span by div/,
  ],
  [
    "a label cut by the window",
    `<span style="${box};left:calc(100vw - 30px)">Nordhafen am Meer</span>`,
    /^cut: .* by the window$/,
  ],
  [
    "a covered label",
    `<span style="${box}">Nordhafen</span><div style="position:absolute;inset:0;background:#000"></div>`,
    /^covered: "Nordhafen" in span by div$/,
  ],
  [
    "a label covered at its end only",
    `<span style="${box}">Nordhafen am Meer</span><div style="position:absolute;left:100px;top:0;width:200px;height:40px;background:#000"></div>`,
    /^covered: "Nordhafen am Meer" in span by div$/,
  ],
  [
    "a covered label on a board in the overview that is no circle",
    `<div class="flow-area zoom-overview"><span style="${box}">Nordhafen</span><div style="position:absolute;inset:0;background:#000"></div></div>`,
    /^covered: "Nordhafen" in span by div$/,
  ],
  [
    "a covered label that lets the pointer through",
    `<span style="${box};pointer-events:none">Nordhafen</span><div style="position:absolute;inset:0;background:#000"></div>`,
    /^covered: "Nordhafen" in span by div$/,
  ],
  [
    "two labels on each other",
    `<span style="${box}">Nordhafen</span><span style="${box};left:12px">Salzmarkt</span>`,
    /^overlap: /,
  ],
  [
    "a covered label under a cover that lets the pointer through",
    `<span style="${box}">Nordhafen</span><div style="position:absolute;inset:0;background:#000;pointer-events:none"></div>`,
    /^covered: "Nordhafen" in span by div$/,
  ],
  [
    "a label under the padding of another label",
    `<span style="${box}">Nordhafen am Meer</span><button style="${box};left:80px;top:0;padding:12px 90px;background:#000">X</button>`,
    /^covered: "Nordhafen am Meer" in span by button$/,
  ],
  [
    "a card past the edge of a fitted canvas",
    `<div class="react-flow" style="${box};width:200px;height:100px;overflow:hidden"><div class="react-flow__node" style="${box};left:150px;width:120px;height:40px"><span>Ort</span></div></div>`,
    /^cut: "Ort" in span by the canvas edge$/,
  ],
  ["a view without a label", "<div></div>", /^empty: /],
  [
    "a title on a label that may not be shortened",
    `<div title="Nordhafen am Meer" style="${box};width:40px;overflow:hidden">Nordhafen am Meer</div>`,
    /^truncated: /,
  ],
];

for (const [name, body, expected] of cases) {
  test(`the label check reports ${name}`, async ({ page }) => {
    await page.setContent(body);
    const found = await labelFindings(page);
    expect(
      found.some((line) => expected.test(line)),
      found.join("\n"),
    ).toBe(true);
  });
}

test("the label check passes what can be read", async ({ page }) => {
  await page.setContent(`
    <span style="${box}">Nordhafen</span>
    <div style="${box};top:40px;width:60px;height:20px;overflow:auto"><span>Salzmarkt am Meer</span></div>
    <div class="story-node" style="${box};top:80px">
      <strong title="Leuchtturmklippe" style="display:block;width:50px;overflow:hidden">
        <span class="node-name" style="display:block;overflow:hidden">Leuchtturmklippe</span>
      </strong>
    </div>
  `);
  expect(await labelFindings(page)).toEqual([]);
});

test("the label check lets a toolbar select be cut on a phone only", async ({ page }) => {
  const select = `<div class="storyboard-board-select"><span class="ui-select-option__label"
    title="Der Weg durch den Nebel" style="${box};width:80px;overflow:hidden;text-overflow:ellipsis">Der Weg durch den Nebel</span></div>`;
  await page.setViewportSize({ width: 719, height: 800 });
  await page.setContent(select);
  expect(await labelFindings(page)).toEqual([]);
  // The arrow alone is not a shortened name.
  await page.setContent(select.replace("width:80px", "width:20px"));
  expect((await labelFindings(page)).some((line) => line.startsWith("truncated: "))).toBe(true);
  await page.setContent(select);
  await page.setViewportSize({ width: 720, height: 800 });
  expect((await labelFindings(page)).some((line) => line.startsWith("truncated: "))).toBe(true);
});
