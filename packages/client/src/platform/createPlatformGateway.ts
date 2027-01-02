import { messageCatalog } from "../i18n/catalogs";
import {
  browserClipboard,
  browserExternalNavigation,
  browserFiles,
  browserPreferences,
  browserSecrets,
} from "./browser/browserPlatformGateway";
import { desktopExternalNavigation } from "./desktop/desktopExternalNavigation";
import { desktopFileGateway } from "./desktop/desktopFileGateway";
import { desktopSessionGateway } from "./desktop/desktopSessionGateway";
import type { FileGateway, PlatformGateway, SessionGateway } from "./PlatformGateway";
import { safeFileName } from "./safeFileName";

const hostFiles: FileGateway = {
  save(name, content) {
    return (desktopFileGateway() ?? browserFiles).save(name, content);
  },
};

const hostSession: SessionGateway = {
  async openCode() {
    return (await desktopSessionGateway()?.openCode()) ?? null;
  },
  reopensInPlace() {
    return desktopSessionGateway() !== null;
  },
};

// The language of the page and not `readUiLocale`: that one reads this gateway's preferences.
const reservedName = (name: string) =>
  messageCatalog(document.documentElement.lang).fileReservedName.replace("{name}", () => name);

export function createPlatformGateway(overrides: Partial<PlatformGateway> = {}): PlatformGateway {
  const selectedFiles = overrides.files ?? hostFiles;
  return {
    preferences: browserPreferences,
    secrets: browserSecrets,
    clipboard: browserClipboard,
    externalNavigation: desktopExternalNavigation(browserExternalNavigation),
    session: hostSession,
    ...overrides,
    files: {
      save: (name, content) => selectedFiles.save(safeFileName(name, reservedName), content),
    },
  };
}
