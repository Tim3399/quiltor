import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@xyflow/react/dist/style.css";
import "../../packages/client/src/design/index.css";
import { App } from "../../packages/client/src/app/Application";
import { I18nProvider } from "../../packages/client/src/i18n";
import { installDropGuard } from "../../packages/client/src/platform/browser/dropGuard";
import { createPlatformGateway } from "../../packages/client/src/platform/createPlatformGateway";
import { createHttpApplicationGateway } from "../../packages/client/src/platform/http";
import {
  configureQuiltorClient,
  createQuiltorClient,
} from "../../packages/client/src/platform/QuiltorClient";

installDropGuard();
const platform = createPlatformGateway();
configureQuiltorClient(createQuiltorClient(platform, createHttpApplicationGateway(platform)));

// biome-ignore lint/style/noNonNullAssertion: #root is part of the static index.html this entry is built into.
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <I18nProvider>
      <App />
    </I18nProvider>
  </StrictMode>,
);
