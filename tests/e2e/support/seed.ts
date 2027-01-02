import type { Page } from "@playwright/test";
import type { Manuscript } from "../../../packages/client/src/modules/manuscript";
import { encodeManuscriptV1 } from "../../../packages/client/src/platform/contracts/v1/manuscript";
import { encodeStoryWorldV1 } from "../../../packages/client/src/platform/contracts/v1/storyWorld";
import { createTestWorld, expect, type TestWorld } from "./world-fixture";
import { ifMatch, revisionFromEtag } from "./etag";

/**
 * Replace one versioned world document (manuscript, state, storyboards) through the HTTP API.
 * Reads the current revision from the ETag and writes with If-Match, so it works on fresh and
 * already edited worlds alike.
 */
export async function putVersioned(
  page: Page,
  path: string,
  encode: (revision: number) => unknown,
  options: { timeout?: number } = {},
): Promise<void> {
  const current = await page.request.get(path);
  expect(current.ok(), await current.text()).toBe(true);
  const revision = revisionFromEtag(current.headers().etag);
  const saved = await page.request.put(path, {
    headers: { "If-Match": ifMatch(revision) },
    data: encode(revision),
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
  });
  expect(saved.ok(), await saved.text()).toBe(true);
}

/** Create a test world, store the given manuscript in it, and by default open it in the editor. */
export async function seedManuscriptWorld(
  page: Page,
  title: string,
  manuscript: Manuscript,
  options: {
    open?: boolean;
    timeout?: number;
    /** Elements the text is linked to; a link to an unknown one goes when the world opens. */
    elements?: Array<{ id: string; name: string }>;
    /** Moments the chapters are set at: the server refuses a chapter at an unknown one. */
    moments?: Array<{ id: string; title: string }>;
  } = {},
): Promise<TestWorld> {
  // world: this helper is how a spec gets a world with its own chapters.
  const world = await createTestWorld(page, title);
  const { elements = [], moments = [] } = options;
  if (elements.length || moments.length)
    await putVersioned(page, `/api/state?world=${world.id}`, (revision) =>
      encodeStoryWorldV1(
        {
          nodes: elements.map((element) => ({ x: 0, y: 0, ...element })),
          edges: [],
          timeline: moments.map((moment, at) => ({ time: at, position: at, ...moment })),
        },
        revision,
      ),
    );
  await putVersioned(
    page,
    `/api/manuscript?world=${world.id}`,
    (revision) => encodeManuscriptV1(manuscript, revision),
    { timeout: options.timeout },
  );
  if (options.open ?? true) {
    await page.goto(`/?world=${world.id}`);
    await page.getByRole("toolbar", { name: "Manuskript" }).waitFor();
  }
  return world;
}
