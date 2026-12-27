import { describe, expect, it } from "vitest";
import { gardenBeds, gardenPlants } from "./gardenPicture";

const counted = (grown: number) => {
  const plants = gardenPlants(grown);
  const of = (stage: string) => plants.filter((plant) => plant.stage === stage).length;
  return {
    beds: gardenBeds(grown).length,
    plants: plants.length,
    sprout: of("sprout"),
    leaves: of("leaves"),
    bud: of("bud"),
    blossom: of("blossom"),
  };
};

describe("the garden's picture", () => {
  it.each([
    // days, beds, plants, sprout, leaves, bud, blossom
    [0, 0, 0, 0, 0, 0, 0],
    [1, 1, 1, 1, 0, 0, 0],
    [4, 1, 1, 0, 0, 0, 1],
    [5, 1, 2, 1, 0, 0, 1],
    [10, 1, 3, 0, 1, 0, 2],
    [40, 1, 10, 0, 0, 0, 10],
    [41, 2, 11, 1, 0, 0, 10],
    [100, 3, 25, 0, 0, 0, 25],
    [400, 10, 100, 0, 0, 0, 100],
    [1000, 25, 250, 0, 0, 0, 250],
    [1001, 25, 250, 0, 0, 0, 250],
  ])("shows %i days", (days, beds, plants, sprout, leaves, bud, blossom) => {
    expect(counted(days)).toEqual({ beds, plants, sprout, leaves, bud, blossom });
  });

  it("stands the newest bed first and keeps every plant where it grew", () => {
    expect(gardenBeds(100).map((bed) => bed[0]?.index)).toEqual([20, 10, 0]);
    expect(gardenPlants(101).slice(0, 25)).toEqual(gardenPlants(100));
  });
});
