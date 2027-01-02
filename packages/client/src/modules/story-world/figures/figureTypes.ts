import {
  Boxes,
  Building2,
  Lightbulb,
  type LucideIcon,
  MapPin,
  PawPrint,
  Users,
} from "lucide-react";
import type { MessageKey } from "../../../i18n";
import type { FigureKind } from "../model";

/** The kinds of element in the order the lists of the world name them. */
export const FIGURE_KINDS: readonly FigureKind[] = [
  "person",
  "tier",
  "ort",
  "organisation",
  "objekt",
  "konzept",
];

export const FIGURE_KIND_ICON: Record<FigureKind, LucideIcon> = {
  person: Users,
  tier: PawPrint,
  ort: MapPin,
  organisation: Building2,
  objekt: Boxes,
  konzept: Lightbulb,
};

export type FigureElementType = {
  kind: FigureKind;
  label: MessageKey;
  initialName: MessageKey;
  quick: boolean;
};

export const FIGURE_ELEMENT_TYPES: FigureElementType[] = [
  {
    kind: "person",
    label: "figure",
    initialName: "newFigureName",
    quick: true,
  },
  { kind: "ort", label: "place", initialName: "newPlace", quick: true },
  {
    kind: "konzept",
    label: "concept",
    initialName: "newConceptName",
    quick: true,
  },
  {
    kind: "tier",
    label: "animal",
    initialName: "newAnimalName",
    quick: false,
  },
  {
    kind: "organisation",
    label: "organisation",
    initialName: "newOrganisationName",
    quick: false,
  },
  {
    kind: "objekt",
    label: "object",
    initialName: "newObjectName",
    quick: false,
  },
];
