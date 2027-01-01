import { expect, it } from "vitest";
import { quiltorClient } from "../../platform";
import { byFamily, documentGateway } from "./documentFamilies";

it("names for each family the gateway its documents go through", () => {
  const { manuscript, storyWorld, storyboards } = quiltorClient.application;
  const gateways = byFamily(documentGateway);
  expect(gateways.manuscript).toBe(manuscript);
  expect(gateways.figures).toBe(storyWorld);
  expect(gateways.storyboards).toBe(storyboards);
});
