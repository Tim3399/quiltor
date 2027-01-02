import { assistant } from "./assistant";
import { assistantClientAi } from "./assistantClientAi";
import { assistantUsage } from "./assistantUsage";
import { auth } from "./auth";
import { common } from "./common";
import { figures } from "./figures";
import { files } from "./files";
import { garden } from "./garden";
import { manuscript } from "./manuscript";
import { manuscriptExport } from "./manuscriptExport";
import { manuscriptImport } from "./manuscriptImport";
import { menus } from "./menus";
import { places } from "./places";
import { shared } from "./shared";
import { shell } from "./shell";
import { storyboard } from "./storyboard";
import { timeline } from "./timeline";
import { tools } from "./tools";
import { worlds } from "./worlds";
import { writing } from "./writing";

const catalog = {
  ...common,
  ...shared,
  ...shell,
  ...worlds,
  ...manuscript,
  ...manuscriptExport,
  ...manuscriptImport,
  ...figures,
  ...timeline,
  ...tools,
  ...assistant,
  ...assistantClientAi,
  ...assistantUsage,
  ...places,
  ...writing,
  ...menus,
  ...auth,
  ...storyboard,
  ...files,
  ...garden,
} as const;

export { catalog as de };
export default catalog;
