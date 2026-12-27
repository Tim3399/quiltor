/* biome-ignore-all lint/suspicious/noTemplateCurlyInString: `${theme}` is matched as text in the spec's source, not interpolated. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const SPEC = "tests/e2e/visual-baseline.spec.ts";
const SNAPSHOTS = "tests/e2e/visual-baseline.spec.ts-snapshots";
const WORKFLOWS = ".github/workflows";
const CONFIG = "playwright.config.ts";

/** GitHub runner labels mapped to the platform name Node reports. */
const NEWLINE = String.fromCharCode(10);

const RUNNER_PLATFORMS = Object.freeze({ macos: "darwin", ubuntu: "linux", windows: "win32" });

/** Job blocks of a workflow, keyed by nothing -- only their text is needed here. */
function jobBlocks(source) {
  const lines = source.split(NEWLINE);
  const starts = [];
  lines.forEach((line, index) => {
    if (/^ {2}[\w-]+:\s*$/u.test(line)) starts.push(index);
  });
  return starts.map((start, position) =>
    lines.slice(start, starts[position + 1] ?? lines.length).join(NEWLINE),
  );
}

/**
 * Every platform a job that actually runs the browser suite sits on.
 *
 * Asking which platforms the repository uses at all is the wrong question: a macOS runner
 * that only signs a release build never compares a single pixel.
 */
function runnerLabels(block) {
  const value = block.match(/runs-on:\s*([^\n#]+)/u)?.[1]?.trim();
  if (!value) return [];
  const key = value.match(/^\$\{\{\s*matrix\.([a-z_][a-z0-9_]*)\s*\}\}$/u)?.[1];
  if (!key) return [value];
  // `runs-on: ${{ matrix.os }}` would otherwise not be a readable runner -- and a job whose
  // platform this check cannot read is a job whose missing images it does not report. Exactly
  // the gap this is here to close.
  const list = block.match(new RegExp(`\\n\\s*${key}:\\s*\\[([^\\]]*)\\]`, "u"))?.[1];
  return list ? list.split(",").map((entry) => entry.trim().replace(/^["']|["']$/gu, "")) : [];
}

export function suitePlatforms(files) {
  const platforms = new Set();
  for (const source of files) {
    for (const block of jobBlocks(source)) {
      if (!/playwright test|test:e2e/u.test(block)) continue;
      for (const label of runnerLabels(block)) {
        const platform = RUNNER_PLATFORMS[label.split("-")[0]];
        if (platform) platforms.add(platform);
      }
    }
  }
  return platforms;
}

/**
 * Every image the spec expects on one platform, without the platform suffix.
 *
 * Read from the spec itself and from the project list of the Playwright config, so that no
 * second list has to be kept. A screenshot call this cannot read is reported: skipping it
 * would be a gap nobody hears of. The text is read, not imported, because the workflow's gap
 * job runs without `npm ci`.
 */
function expectedImages(spec, config, violations) {
  const themeLists = new Set(
    [...spec.matchAll(/for \(const theme of \[([^\]]*)\]/gu)].map((match) => match[1]),
  );
  const themes =
    themeLists.size === 1 ? [...[...themeLists][0].matchAll(/"([\w-]+)"/gu)].map((m) => m[1]) : [];
  const projectList = config.split("projects:")[1] ?? "";
  // A project with a `testMatch` of its own runs those specs only (T-685).
  const own = (settings) => settings.match(/\btestMatch:\s*"([^"]+)"/u)?.[1];
  const projects = projectList
    .split(/\bname:\s*(?=")/u)
    .slice(1)
    .filter((settings) => !own(settings) || own(settings).endsWith(SPEC.split("/").at(-1)))
    .map((settings) => settings.match(/^"([\w-]+)"/u)?.[1])
    .filter(Boolean);
  if (!projects.length) violations.push(`No project name could be read from ${CONFIG}.`);

  const calls = spec.split(".toHaveScreenshot(").slice(1);
  if (!calls.length) violations.push(`No screenshot name could be read from ${SPEC}.`);
  const stems = new Set();
  for (const call of calls) {
    const name = call.match(/^\s*[`"]([^`"]+)\.png[`"]/u)?.[1];
    const views = name?.includes("${theme}")
      ? themes.map((theme) => name.replaceAll("${theme}", theme))
      : [name];
    if (!name || !views.length || views.some((view) => view.includes("${"))) {
      const shown = call.split(NEWLINE, 1)[0].trim();
      violations.push(`A screenshot name in ${SPEC} cannot be read: toHaveScreenshot(${shown}`);
      continue;
    }
    for (const view of views) {
      for (const project of projects) stems.add(`${view}-${project}`);
    }
  }
  return [...stems].sort();
}

/**
 * A gate that runs nowhere is not a gate.
 *
 * Pixel baselines are versioned per platform, because font rasterisation differs. That only
 * guards anything while every platform running the suite actually has a set: a job without
 * baselines skips its comparison, and the suite reports green while comparing nothing. This
 * check names the images each of these platforms still owes.
 */
export function checkVisualBaselineReach(repositoryRoot) {
  const violations = [];
  const specPath = resolve(repositoryRoot, SPEC);
  const workflowDirectory = resolve(repositoryRoot, WORKFLOWS);
  if (!existsSync(specPath) || !existsSync(workflowDirectory)) return violations;
  const configPath = resolve(repositoryRoot, CONFIG);
  const config = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";

  const files = readdirSync(workflowDirectory)
    .filter((name) => /\.ya?ml$/u.test(name))
    .map((name) => readFileSync(resolve(workflowDirectory, name), "utf8"));
  const platforms = [...suitePlatforms(files)].sort();

  const snapshotDirectory = resolve(repositoryRoot, SNAPSHOTS);
  const images = existsSync(snapshotDirectory)
    ? readdirSync(snapshotDirectory).filter((name) => name.endsWith(".png"))
    : [];

  if (!platforms.length) {
    violations.push(`No job runs ${SPEC}; the baselines are compared nowhere.`);
    return violations;
  }

  // Held against what the spec names, not against what the other platforms have: an image
  // deleted on every platform at once -- the way a design change is accepted -- was missed by
  // that comparison, and the bootstrap run, which hangs on this answer, skipped itself.
  const expected = expectedImages(readFileSync(specPath, "utf8"), config, violations);
  const present = new Set(images);

  for (const platform of platforms) {
    const missing = expected.filter((stem) => !present.has(`${stem}-${platform}.png`));
    if (!images.some((name) => name.endsWith(`-${platform}.png`))) {
      violations.push(
        `${platform}: a job compares there, but ${SNAPSHOTS} holds no set. ` +
          'Run the "Generate visual baselines" workflow once; it only fills what is missing.',
      );
    } else if (missing.length) {
      violations.push(
        `${platform}: ${missing.length} image(s) the spec names are missing ` +
          `(${missing.join(", ")}). The "Generate visual baselines" workflow adds them.`,
      );
    }
  }

  return violations;
}

export function formatVisualBaselineReport(violations) {
  return violations.length
    ? ["Visual-baseline reach failed:", ...violations.map((line) => `- ${line}`)].join(NEWLINE)
    : "Visual-baseline reach holds.";
}
