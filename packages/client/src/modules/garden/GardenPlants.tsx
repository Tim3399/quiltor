import type { ReactNode } from "react";
import { jitter, type Plant, type PlantKind } from "./gardenPicture";
import "./garden.css";

/** Every plant is drawn in a box of this size and stands on the middle of its lower edge. */
const BOX = { width: 32, height: 56, foot: 54 };

const stem = (d: string) => <path className="garden-stem" d={d} />;
const leaf = (d: string) => <path className="garden-leaf" d={d} />;
const petal = (d: string) => <path className="garden-petal" d={d} />;
const closed = (d: string) => <path className="garden-closed" d={d} />;

const SPROUT = (
  <>
    {stem("M16 54 C15.4 49 16.8 44 16 39")}
    {leaf("M16 41 C10 42 6.5 38.5 6 33.5 C12 33 15.5 35.5 16 41 Z")}
    {leaf("M16 39.5 C19.5 39 24.5 35.5 25 30 C19.5 30.5 16 34 16 39.5 Z")}
  </>
);

type Drawing = Record<"leaves" | "bud" | "open" | "closed", ReactNode>;

const DRAWINGS: Record<PlantKind, Drawing> = {
  daisy: {
    leaves: (
      <>
        {stem("M16 54 C15 48 17 42 16 34")}
        {leaf("M16 50 C11 51 6 48 5 43 C11 42 15 45 16 50 Z")}
        {leaf("M16 45 C21 45 26 42 27 37 C21 36.5 17 40 16 45 Z")}
        {leaf("M16 37 C13 36 11 33 11.5 30 C14.5 31 16 33.5 16 37 Z")}
      </>
    ),
    bud: (
      <>
        {stem("M16 54 C15 45 17.5 34 16 22")}
        {leaf("M16 49 C11 50 6 47 5 42 C11 41 15 44 16 49 Z")}
        {leaf("M16 41 C21 41 25 38 26 33 C21 33 17 36 16 41 Z")}
        {petal("M16 22 C12 21 12 15 16 12 C20 15 20 21 16 22 Z")}
        {leaf(
          "M16 23 C13 23 11.5 20 12 17.5 C14 20 15 21 16 21.5 C17 21 18 20 20 17.5 C20.5 20 19 23 16 23 Z",
        )}
      </>
    ),
    open: (
      <>
        {stem("M16 54 C15 45 17.5 32 16 19")}
        {leaf("M16 49 C11 50 6 47 5 42 C11 41 15 44 16 49 Z")}
        {leaf("M16 40 C21 40 25 37 26 32 C21 32 17 35 16 40 Z")}
        {petal("M16 15 C13 11 13.5 5 16 4 C18.5 5 19 11 16 15 Z")}
        {petal("M17 15.5 C18 11 22.5 7.5 25 8.5 C26 11 22 15 17 15.5 Z")}
        {petal("M17.5 17 C21.5 15 27 16 27.5 18.5 C26 21 21 20.5 17.5 17 Z")}
        {petal("M16.5 18 C20 19.5 23 24.5 21.5 26.5 C19 27 16.5 23 16.5 18 Z")}
        {petal("M15.5 18 C15.5 23 13 27 10.5 26.5 C9 24.5 12 19.5 15.5 18 Z")}
        {petal("M14.5 17 C11 20.5 6 21 4.5 18.5 C5 16 10.5 15 14.5 17 Z")}
        {petal("M15 15.5 C10 15 6 11 7 8.5 C9.5 7.5 14 11 15 15.5 Z")}
        <circle className="garden-heart" cx="16" cy="16.5" r="2.8" />
      </>
    ),
    closed: (
      <>
        {stem("M16 54 C15 45 17.5 32 16 19")}
        {leaf("M16 49 C11 50 6 47 5 42 C11 41 15 44 16 49 Z")}
        {leaf("M16 40 C21 40 25 37 26 32 C21 32 17 35 16 40 Z")}
        {closed("M16 20 C11 19 10.5 11 16 4 C21.5 11 21 19 16 20 Z")}
        {closed("M16 20 C14.5 15 14.5 10 16 4.5")}
        {leaf(
          "M16 21.5 C13 21.5 11 18.5 11.5 15.5 C13.5 18.5 15 19.5 16 19.5 C17 19.5 18.5 18.5 20.5 15.5 C21 18.5 19 21.5 16 21.5 Z",
        )}
      </>
    ),
  },
  tulip: {
    leaves: (
      <>
        {stem("M16 54 C16 49 15.5 45 16 40")}
        {leaf("M16 53 C10 51 6 43 7.5 33 C13 38 16 45 16 53 Z")}
        {leaf("M16 53 C21 50 25.5 44 24.5 36 C19.5 39.5 16.5 45.5 16 53 Z")}
      </>
    ),
    bud: (
      <>
        {stem("M16 54 C16.5 44 15 34 16 24")}
        {leaf("M16 53 C10 51 6 43 7.5 31 C13 37 16 45 16 53 Z")}
        {leaf("M16 53 C21 50 25.5 44 24.5 34 C19.5 38 16.5 45 16 53 Z")}
        {petal("M16 24 C12.5 22 12.5 16 16 12 C19.5 16 19.5 22 16 24 Z")}
      </>
    ),
    open: (
      <>
        {stem("M16 54 C16.5 43 15 33 16 23")}
        {leaf("M16 53 C10 51 6 43 7.5 31 C13 37 16 45 16 53 Z")}
        {leaf("M16 53 C21 50 25.5 44 24.5 34 C19.5 38 16.5 45 16 53 Z")}
        {petal(
          "M16 23 C9 22 7 15 8 7 C10.5 9 12 11 13 13 C13.5 9 14.5 6 16 4 C17.5 6 18.5 9 19 13 C20 11 21.5 9 24 7 C25 15 23 22 16 23 Z",
        )}
        {stem("M13 13 C13.5 17 14.5 20 16 23 M19 13 C18.5 17 17.5 20 16 23")}
      </>
    ),
    closed: (
      <>
        {stem("M16 54 C16.5 43 15 33 16 23")}
        {leaf("M16 53 C10 51 6 43 7.5 31 C13 37 16 45 16 53 Z")}
        {leaf("M16 53 C21 50 25.5 44 24.5 34 C19.5 38 16.5 45 16 53 Z")}
        {closed("M16 23 C10 22 9.5 12 16 4 C22.5 12 22 22 16 23 Z")}
        {closed("M16 23 C13.5 17 13.5 10 16 4.5")}
      </>
    ),
  },
  bell: {
    leaves: (
      <>
        {stem("M14 54 C13.5 47 14 40 17 33")}
        {leaf("M14 51 C9 52 5 49 4.5 45 C9.5 44 13 47 14 51 Z")}
        {leaf("M14 45 C18.5 46 23 43 23.5 39 C19 38 15.5 41 14 45 Z")}
        {leaf("M15 39 C11.5 38.5 9.5 35.5 10 32.5 C13.5 33.5 15 36 15 39 Z")}
      </>
    ),
    bud: (
      <>
        {stem("M13 54 C12 40 12 24 18 17 C21 14 25 15 25 19")}
        {stem("M13.5 31 C16 27 19 27 20 30")}
        {leaf("M13 51 C8 52 4 49 3.5 45 C8.5 44 12 47 13 51 Z")}
        {leaf("M13 44 C17.5 45 22 42 22.5 38 C18 37 14.5 40 13 44 Z")}
        {petal("M25 18 C27.5 20 28 24 25 26 C22 24 22.5 20 25 18 Z")}
        {petal("M20 29 C22.5 31 22.5 34.5 20 36 C17.5 34.5 17.5 31 20 29 Z")}
      </>
    ),
    open: (
      <>
        {stem("M13 54 C12 38 11 18 18 11 C21.5 8 25.5 9 25.5 14")}
        {stem("M12.5 27 C15 22 19 22 20 26")}
        {leaf("M13 51 C8 52 4 49 3.5 45 C8.5 44 12 47 13 51 Z")}
        {leaf("M13 43 C17.5 44 22 41 22.5 37 C18 36 14.5 39 13 43 Z")}
        {petal(
          "M25.5 13 C29 14 30 20 31 24 C28.5 22.5 27.5 22.5 26.5 24.5 C25.5 22.5 24.5 22.5 23.5 24.5 C22.5 22.5 21.5 22.5 19.5 24 C21 20 22 14 25.5 13 Z",
        )}
        {petal(
          "M20 25 C23.5 26 24.5 32 25.5 36 C23 34.5 22 34.5 21 36.5 C20 34.5 19 34.5 18 36.5 C17 34.5 16 34.5 14 36 C15.5 32 16.5 26 20 25 Z",
        )}
      </>
    ),
    closed: (
      <>
        {stem("M13 54 C12 38 11 18 18 11 C21.5 8 25.5 9 25.5 14")}
        {stem("M12.5 27 C15 22 19 22 20 26")}
        {leaf("M13 51 C8 52 4 49 3.5 45 C8.5 44 12 47 13 51 Z")}
        {leaf("M13 43 C17.5 44 22 41 22.5 37 C18 36 14.5 39 13 43 Z")}
        {closed("M25.5 13 C28.5 15 29 21 25.5 25 C22 21 22.5 15 25.5 13 Z")}
        {closed("M20 25 C23 27 23.5 33 20 37 C16.5 33 17 27 20 25 Z")}
      </>
    ),
  },
  spike: {
    leaves: (
      <>
        {stem("M16 54 C16 48 15 42 15 34")}
        {stem("M16 54 C18 47 20 42 22 37")}
        {stem("M16 54 C13 48 11 43 9 40")}
        {leaf("M15.5 46 C12.5 44 11.5 40 12 37.5 C14.5 39.5 15.5 42.5 15.5 46 Z")}
        {leaf("M18 46 C21 45 23.5 43 24.5 41 C21.5 40.5 19 42.5 18 46 Z")}
      </>
    ),
    bud: (
      <>
        {stem("M16 54 C16 42 14.5 30 15 14")}
        {stem("M16 54 C18 44 21 34 23 24")}
        {leaf("M16 49 C12 48 8 44 7 40 C11.5 40.5 15 44 16 49 Z")}
        {leaf("M17 47 C21 46.5 25 44 26 41 C21.5 40.5 18.5 43 17 47 Z")}
        {petal(
          "M15 24 C13 22 12.5 19 13 17 C15 18 15.5 21 15 24 Z M15 20 C17 18 18 15 17.5 13 C15.5 14 14.5 17 15 20 Z M15 16 C13.5 14 13.5 11.5 15 9 C16.5 11.5 16.5 14 15 16 Z",
        )}
        {petal("M22.5 27 C21 25 21.5 22 23.5 20 C25 22 24.5 25 22.5 27 Z")}
      </>
    ),
    open: (
      <>
        {stem("M16 54 C16 40 14 26 15 10")}
        {stem("M16 54 C18 42 22 30 24 18")}
        {stem("M16 54 C13 44 10 36 8 27")}
        {leaf("M16 49 C12 48 8 44 7 40 C11.5 40.5 15 44 16 49 Z")}
        {leaf("M17 47 C21 46.5 25 44 26 41 C21.5 40.5 18.5 43 17 47 Z")}
        {[
          [15, 8],
          [12.8, 13],
          [17.2, 14],
          [13, 19],
          [17, 20],
          [15, 25],
          [24, 17],
          [21.8, 22],
          [25.6, 24],
          [22, 28],
          [8, 26],
          [6, 31],
          [10.5, 31.5],
          [9, 36],
        ].map(([x, y]) => (
          <ellipse className="garden-petal" key={`${x}-${y}`} cx={x} cy={y} rx="2.3" ry="3" />
        ))}
      </>
    ),
    closed: (
      <>
        {stem("M16 54 C16 40 14 26 15 10")}
        {stem("M16 54 C18 42 22 30 24 18")}
        {stem("M16 54 C13 44 10 36 8 27")}
        {leaf("M16 49 C12 48 8 44 7 40 C11.5 40.5 15 44 16 49 Z")}
        {leaf("M17 47 C21 46.5 25 44 26 41 C21.5 40.5 18.5 43 17 47 Z")}
        {closed("M15 27 C11.5 22 12.5 12 15 7 C17.5 12 18.5 22 15 27 Z")}
        {closed("M23 30 C20.5 26 21.5 20 24.5 15 C27 20 26 27 23 30 Z")}
        {closed("M9.5 37 C6 34 6 29 7.5 24 C11 28 12 33 9.5 37 Z")}
      </>
    ),
  },
};

/** The form of a plant: at rest a blossom is closed, everything else stays as it is. */
function plantForm(plant: Plant, resting: boolean): string {
  if (plant.stage === "sprout") return "sprout";
  if (plant.stage !== "blossom") return `${plant.kind}-${plant.stage}`;
  return `${plant.kind}-${resting ? "closed" : "open"}`;
}

/** The 17 forms, once for a garden; every plant uses one of them. */
export function GardenSymbols({ prefix }: { prefix: string }) {
  const symbols: Array<[string, ReactNode]> = [
    ["sprout", SPROUT],
    ...Object.entries(DRAWINGS).flatMap(([kind, drawing]) =>
      Object.entries(drawing).map(([form, shape]): [string, ReactNode] => [
        `${kind}-${form}`,
        shape,
      ]),
    ),
  ];
  return (
    <svg className="garden-symbols" aria-hidden="true" focusable="false">
      {symbols.map(([name, shape]) => (
        <symbol
          key={name}
          id={`${prefix}${name}`}
          viewBox={`0 0 ${BOX.width} ${BOX.height}`}
          overflow="visible"
        >
          {shape}
        </symbol>
      ))}
    </svg>
  );
}

type Placed = { plant: Plant; x: number; y: number };

function Planted({
  placed,
  prefix,
  resting,
}: {
  placed: Placed;
  prefix: string;
  resting: boolean;
}) {
  const { plant, x, y } = placed;
  const scale = 0.9 + jitter(plant.index, 3) * 0.22;
  const mirrored = jitter(plant.index, 4) > 0.5;
  return (
    <use
      data-stage={plant.stage}
      data-form={plantForm(plant, resting)}
      href={`#${prefix}${plantForm(plant, resting)}`}
      x={-BOX.width / 2}
      y={-BOX.foot}
      width={BOX.width}
      height={BOX.height}
      transform={`translate(${x} ${y}) scale(${mirrored ? -scale : scale} ${scale})`}
    />
  );
}

const BED = { width: 300, height: 108 };

/** A young bed fills from the middle outward: the steps from the middle, in the order of
 * growth. A plant's place never changes. */
const FROM_MIDDLE = [0, -1, 1, -2, 2, -3, 3, -4, 4, 5];

/** A place in a bed. Plants stand in two staggered rows, a little off the ruler. */
function bedPlace(plant: Plant, slot: number): Placed {
  const step = FROM_MIDDLE[slot] as number;
  const front = step % 2 !== 0;
  return {
    plant,
    x: 146 + step * 27 + (jitter(plant.index, 1) - 0.5) * 7,
    y: (front ? 99 : 93) + (jitter(plant.index, 2) - 0.5) * 3,
  };
}

/** One bed of up to ten plants; without plants, its bare soil. */
export function GardenBed({
  plants,
  prefix,
  resting,
}: {
  plants: readonly Plant[];
  prefix: string;
  resting: boolean;
}) {
  // The back row first, so that the front one stands before it.
  const placed = plants.map(bedPlace).sort((left, right) => left.y - right.y);
  return (
    <svg
      className="garden-bed"
      viewBox={`0 0 ${BED.width} ${BED.height}`}
      aria-hidden="true"
      focusable="false"
    >
      <path
        className="garden-soil"
        d="M6 92 C40 84 92 89 138 86 C192 82 252 86 294 91 C297 97 270 103 214 103 C150 105 70 105 30 101 C10 99 3 96 6 92 Z"
      />
      <path
        className="garden-furrow"
        d="M26 97 C52 95 66 98 90 96 M128 100 C158 98 180 101 204 98 M236 96 C250 94 262 96 272 95"
      />
      {placed.map((item) => (
        <Planted key={item.plant.index} placed={item} prefix={prefix} resting={resting} />
      ))}
      <path
        className="garden-grass"
        d="M9 95 C10 91 9 88 7 86 M11 95 C12 91 14 89 16 88 M286 96 C286 92 284 89 282 88 M289 96 C290 92 292 90 294 89"
      />
    </svg>
  );
}

/** The newest few plants in one row, for the foot of a narrow column. */
export function GardenRow({
  plants,
  prefix,
  resting,
}: {
  plants: readonly Plant[];
  prefix: string;
  resting: boolean;
}) {
  return (
    <svg className="garden-row" viewBox="0 -4 160 66" aria-hidden="true" focusable="false">
      <path className="garden-furrow" d="M6 57 C40 54 70 58 104 55 C128 54 142 56 154 57" />
      {plants.map((plant, slot) => (
        <Planted
          key={plant.index}
          placed={{
            plant,
            x: 80 + (slot - (plants.length - 1) / 2) * 29,
            y: 55 + (jitter(plant.index, 2) - 0.5) * 4,
          }}
          prefix={prefix}
          resting={resting}
        />
      ))}
    </svg>
  );
}
