import {
  browserClipboard,
  browserExternalNavigation,
  browserFiles,
  browserPreferences,
} from "./browser/browserPlatformGateway";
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
  async reopen() {
    return (await desktopSessionGateway()?.reopen()) ?? false;
  },
};

export function createPlatformGateway(overrides: Partial<PlatformGateway> = {}): PlatformGateway {
  const selectedFiles = overrides.files ?? hostFiles;
  return {
    preferences: browserPreferences,
    clipboard: browserClipboard,
    externalNavigation: browserExternalNavigation,
    session: hostSession,
    ...overrides,
    files: {
      save: (name, content) => selectedFiles.save(safeFileName(name), content),
    },
  };
}
