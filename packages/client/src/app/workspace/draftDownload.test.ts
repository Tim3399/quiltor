import { afterEach, expect, it, vi } from "vitest";
import { type Translate, translateUiMessage } from "../../i18n";
import { quiltorClient } from "../../platform";
import { downloadDraft } from "./draftDownload";

afterEach(() => vi.restoreAllMocks());

it.each([
  ["de", "Quiltor-Entwurf"],
  ["en", "Quiltor-Draft"],
])("names a rescued draft in the interface language %s (T-299)", async (locale, name) => {
  const save = vi
    .spyOn(quiltorClient.platform.files, "save")
    .mockResolvedValue({ status: "saved" });
  const t: Translate = (key, params) => translateUiMessage(locale, key, params);
  const chapters = [{ id: "c1", title: "Prolog", body: "Hallo", note: "" }];
  await downloadDraft("manuscript", { family: "manuscript", savedAt: 1, value: { chapters } }, t);
  await downloadDraft("figures", { family: "figures", savedAt: 1, value: { later: true } }, t);
  expect(save.mock.calls.map(([file]) => file)).toEqual([`${name}.txt`, `${name}.json`]);
});
