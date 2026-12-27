/** What the garden shows, derived from one number: the days that have counted. */

/** Four days make a plant, ten plants a bed; the garden is full at 1,000 days (T-489). */
const DAYS_PER_PLANT = 4;
const PLANTS_PER_BED = 10;
export const FULL_DAYS = 1000;

const PLANT_KINDS = ["daisy", "tulip", "bell", "spike"] as const;
export type PlantKind = (typeof PLANT_KINDS)[number];
type PlantStage = "sprout" | "leaves" | "bud" | "blossom";
const STAGES: readonly PlantStage[] = ["sprout", "leaves", "bud", "blossom"];

export type Plant = { index: number; kind: PlantKind; stage: PlantStage };

/** The plants in the order in which they grew. It depends on the number only. */
export function gardenPlants(grown: number): Plant[] {
  const days = Math.max(0, Math.min(Math.floor(grown), FULL_DAYS));
  return Array.from({ length: Math.ceil(days / DAYS_PER_PLANT) }, (_, index) => ({
    index,
    kind: PLANT_KINDS[index % PLANT_KINDS.length] as PlantKind,
    stage: STAGES[Math.min(days - index * DAYS_PER_PLANT, DAYS_PER_PLANT) - 1] as PlantStage,
  }));
}

/** The beds, the newest first, so that today's growth is seen without scrolling. */
export function gardenBeds(grown: number): Plant[][] {
  const plants = gardenPlants(grown);
  return Array.from({ length: Math.ceil(plants.length / PLANTS_PER_BED) }, (_, bed) =>
    plants.slice(bed * PLANTS_PER_BED, (bed + 1) * PLANTS_PER_BED),
  ).reverse();
}

/** A steady value from 0 to 1 for a plant: the hand that drew it, the same every time. */
export function jitter(index: number, salt: number): number {
  const value = Math.sin(index * 12.9898 + salt * 78.233) * 43758.5453;
  return value - Math.floor(value);
}
