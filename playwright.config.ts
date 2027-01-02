import { defineConfig, devices } from "@playwright/test";
import { resolvePlaywrightWorkers } from "./tests/playwright/workers";

export const baselineViewports = {
  wide: { width: 1440, height: 900 },
  regular: { width: 900, height: 760 },
  compact: { width: 390, height: 844 },
} as const;

/**
 * Specs that run only in the wide project. Every entry says why its result cannot depend on
 * the project's viewport; when in doubt a spec stays in all three. A new spec runs everywhere
 * unless it is added here.
 */
const singleViewportSpecs = [
  // The label check goes through its sizes itself, and its own self-test needs none (T-373).
  "**/example-world-labels.spec.ts",
  "**/label-legibility.spec.ts",
  // Writing in a long note: wheel and finger, at one size.
  "**/storyboard-note-scroll.spec.ts",
  // The clipboard and the https hint at a plain http address: no viewport changes either.
  "**/plain-http-copy.spec.ts",
  // Every block sets its own viewport and isMobile through test.use, so the three projects
  // ran the very same test three times.
  "**/mobile-workspace-tabs.spec.ts",
  // The example-world preview is a server-side flow (open, promote, discard) seen through the
  // world list and one bar; no viewport changes what is sent or kept. The narrow layouts of
  // the world list are covered by world-gate-responsive.spec.ts.
  "**/example-world-preview.spec.ts",
  // Sets its own two viewports and both schemes (T-288).
  "**/assistant-no-model.spec.ts",
  // The helper that seeds saved versions, checked by one request (T-561): no page is looked at.
  "**/example-world-history.spec.ts",
  // The cleanup of the shared world fixture (T-561): what the server still has after a test does
  // not depend on the viewport.
  "**/world-cleanup.spec.ts",
  // The CSP guard in a spec without the world fixture (T-561): one blocked request, no layout.
  "**/csp-guard-base.spec.ts",
  // Sync against a real endpoint is a flow between processes (browser, a second Quiltor, the
  // backup server); no viewport changes what is sent. Each project would start all three again.
  "**/cloud-sync-real-endpoint.spec.ts",
  // A browser engine's job runs against a Quiltor of its own with QUILTOR_TEST_HOOKS=1 (T-61
  // part 8a); the relay and the slot limit are the same at every viewport.
  "**/assistant-client-relay.spec.ts",
  // An own key's way from the field to the provider, with a Quiltor of its own (T-264); the
  // panel's case sets the widths it measures itself.
  "**/assistant-own-key.spec.ts",
  // The style run through a Quiltor of its own and a stub in place of LanguageTool (T-199); the
  // phone case sets its size itself.
  "**/writing-style.spec.ts",
  // The usage limits run against a metered Quiltor of their own with a real ledger (T-584); the
  // share, the notice and the refusal are the same at every viewport.
  "**/assistant-usage-limits.spec.ts",
  // The agreement to an outside AI provider, against a Quiltor of its own (T-713); the spec
  // sets its two window sizes itself.
  "**/assistant-server-consent.spec.ts",
  // Sets each window width it measures itself (T-326); the three projects would repeat it.
  "**/timeline-strip-layout.spec.ts",
  // Sets the two phone sizes it measures itself (T-410); the three projects would repeat it.
  "**/timeline-strip-map-share.spec.ts",
  // A link and a file dropped on the page (T-277): what the page refuses is the same everywhere.
  "**/drop-guard.spec.ts",
  // Sets the window sizes it measures itself (T-684); the three projects would repeat it.
  "**/figure-board-minimap.spec.ts",
  // Sets its own window sizes and zooms (T-261); the three projects would repeat it.
  "**/figure-relationship-keyboard.spec.ts",
  // Sets each window width it measures itself (F-R2-1); the three projects would repeat it.
  "**/app-bar-workspace-tabs.spec.ts",
  // The answer of a world command is lost between server and page (T-431): what is sent, kept
  // and asked again is the same at every viewport.
  "**/world-create-lost-response.spec.ts",
  "**/world-lost-response.spec.ts",
  // Lost answers to saves (T-428): what is sent and what the server decides do not depend on
  // the viewport. The two main cases run at every width in save-answer-lost.spec.ts.
  "**/save-answer-lost-cases.spec.ts",
  // Keys against late renders (T-454): what the editor keeps does not depend on the viewport.
  "**/editor-late-render.spec.ts",
  // Lost answers to restores and syncs (T-447): what is asked, said and loaded does not depend on
  // the viewport; the phone widths are set in the spec.
  "**/outcome-unknown.spec.ts",
  // Jumping through a 50 000-character text with Ctrl+End, Ctrl+Home and Page Up and Down
  // (T-457): the window is set in the spec (1280x800) and the variable is the browser engine,
  // not the project's viewport, so the three projects would repeat the same long runs.
  "**/editor-navigation-keys.spec.ts",
  // Drafts on this device (T-427): what is kept, offered and sent does not depend on the
  // viewport either.
  "**/draft-on-this-device.spec.ts",
  // Sets its own size (320 and 360px) and touch in every test to see the world list's date line
  // at the width where it was cut off (T-444); the project's viewport never reaches it.
  "**/world-list-description.spec.ts",
  // Every test sets its own screen (size, touch, and for the phones the mobile flag) through
  // test.use, from 320x640 to the desktop; the project's viewport and device never reach it, so
  // the three projects ran the same tests three times (T-409, D-358).
  "**/graph-dock-low-map.spec.ts",
  // Every test sets its own size and touch (test.use or setViewportSize) to look at the library's
  // starting state at one window size; the project's viewport never reaches it (T-449).
  "**/storyboard-library-landscape.spec.ts",
  // Sets each window size it measures itself (T-196); the three projects would repeat it.
  "**/storyboard-library-search.spec.ts",
  // Sets the phone and desktop size it measures itself (T-452).
  "**/overlay-landmarks.spec.ts",
  // Sets each window width it measures itself (T-301); the three projects would repeat it.
  "**/canvas-pointer-targets.spec.ts",
  // The preset writes two stored preferences before the page loads and the theme attribute
  // follows the stored one (T-640): nothing in that path reads the viewport.
  "**/interface-preset.spec.ts",
  // Files of a part that do not arrive (T-709): what is held back, kept and loaded again does not
  // depend on the viewport.
  "**/missing-part.spec.ts",
];

export default defineConfig({
  testDir: "./tests/e2e",
  // Windows CI opts into test-level sharding so every fresh runner has a hard-balanced test
  // count instead of a whole-file allocation. Other runs retain file-level grouping.
  fullyParallel: process.env.PLAYWRIGHT_FULLY_PARALLEL === "1",
  // Two isolated browser contexts keep local/release runs moving without overwhelming the
  // shared application server. CI shards override this to one worker per runner.
  workers: resolvePlaywrightWorkers(2),
  // On the Windows runner, creating and opening a world took longer than thirty seconds
  // twice; file locks bite there where Linux merely writes -- the same corner the backend's
  // undeletable temp directory came from. The larger value is a buffer, not an explanation:
  // a test that really hangs still fails, only later. Locally it stays at thirty seconds, so
  // that a test which has grown slow is noticed here.
  timeout: process.env.CI ? 60_000 : 30_000,
  use: {
    // 8010, not 8000: the dev and test API; the product itself keeps 8000. See tools/dev/start-workshop.mjs.
    baseURL: process.env.PLAYWRIGHT_BASE_URL || "http://127.0.0.1:8010",
    // As in playwright.design.config.ts, and for the same reason: a date field draws its
    // format from the machine's language. The timeline strip showed "mm/dd/yyyy" on the
    // Windows runner and "dd.mm.yyyy" on this desk -- 136 pixels of difference in the same
    // baseline image of the same platform. A reference that depends on a machine's regional
    // settings is not comparing the application.
    locale: "de-DE",
    timezoneId: "Europe/Berlin",
    launchOptions: {
      // And one layer deeper: Chromium draws a date field's placeholder from the language
      // of its own interface, not from `locale`. With `locale` alone the runner still
      // showed "mm/dd/yyyy" in the timeline strip and this desk "dd.mm.yyyy" -- always the
      // same 136 pixels of difference in the same image.
      args: ["--lang=de-DE"],
    },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "wide", use: { ...devices["Desktop Chrome"], viewport: baselineViewports.wide } },
    {
      name: "regular",
      use: { ...devices["Desktop Chrome"], viewport: baselineViewports.regular },
      testIgnore: singleViewportSpecs,
    },
    {
      name: "compact",
      use: { ...devices["Desktop Chrome"], viewport: baselineViewports.compact },
      testIgnore: singleViewportSpecs,
    },
    // Safari's engine moves the focus by its own rules (T-685). Opt-in: the gate image and CI
    // install no WebKit.
    ...(process.env.QUILTOR_E2E_WEBKIT
      ? [
          {
            name: "webkit-plain-http",
            testMatch: "**/plain-http-copy.spec.ts",
            use: { ...devices["Desktop Safari"], launchOptions: {} },
          },
        ]
      : []),
  ],
});
