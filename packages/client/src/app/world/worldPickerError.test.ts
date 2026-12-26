import { describe, expect, it } from "vitest";
import { messageCatalog, readUiLocale } from "../../i18n";
import { ApplicationGatewayError, applicationErrorMessage } from "../../platform";
import { worldPickerErrorMessage } from "./worldPickerError";

describe("worldPickerErrorMessage", () => {
  const messages = messageCatalog(readUiLocale());
  const locked = () => new ApplicationGatewayError(messages.errorStorageLocked, "storage.locked");

  it("gives a locked world its own advice in the world picker", () => {
    expect(worldPickerErrorMessage(locked())).toBe(messages.worldPickerStorageLocked);
    expect(messages.worldPickerStorageLocked).not.toMatch(/Entwurf|draft/);
  });

  it("leaves the editor's advice for a locked world unchanged", () => {
    expect(applicationErrorMessage(locked())).toBe(messages.errorStorageLocked);
  });

  it("passes every other error through", () => {
    const damaged = new ApplicationGatewayError(messages.errorWorldDamagedOpen, "world.damaged");
    expect(worldPickerErrorMessage(damaged)).toBe(messages.errorWorldDamagedOpen);
    expect(worldPickerErrorMessage(new Error("boom"))).toBe("boom");
  });
});
