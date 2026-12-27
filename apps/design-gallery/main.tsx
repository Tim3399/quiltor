import { lazy, type ReactNode, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import "@xyflow/react/dist/style.css";
import "../../packages/client/src/design/index.css";
import { DesignGallery } from "../../packages/client/src/design/testing/gallery/DesignGallery";
import { loadWritingStyleScene } from "../../packages/client/src/modules/manuscript";
import { StoryNodeFavouritesScene } from "../../packages/client/src/modules/story-world";
import { createPlatformGateway } from "../../packages/client/src/platform/createPlatformGateway";
import { createHttpApplicationGateway } from "../../packages/client/src/platform/http";
import {
  configureQuiltorClient,
  createQuiltorClient,
} from "../../packages/client/src/platform/QuiltorClient";

const container = document.getElementById("root");
if (!container) throw new Error("Design gallery root is missing");

// A scene is a module component the design system's own catalogue may not import (its registry
// is closed over the public design folders). It lives beside the gallery instead and is opened
// by name: `/?scene=story-node-favourites&theme=dark`.
// A scene with the product's texts reads the language from the host; it asks no server anything.
const platform = createPlatformGateway();
configureQuiltorClient(createQuiltorClient(platform, createHttpApplicationGateway(platform)));

const params = new URLSearchParams(window.location.search);
const theme = params.get("theme") === "dark" ? "dark" : "light";
const WritingStyleScene = lazy(loadWritingStyleScene);
const scenes: Record<string, () => ReactNode> = {
  "story-node-favourites": () => <StoryNodeFavouritesScene theme={theme} />,
  "writing-style": () => (
    <Suspense>
      <WritingStyleScene theme={theme} />
    </Suspense>
  ),
};
const page = scenes[params.get("scene") ?? ""]?.() ?? <DesignGallery />;

createRoot(container).render(<StrictMode>{page}</StrictMode>);
