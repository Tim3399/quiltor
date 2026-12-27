import { TextField } from "../../primitives/TextField";
import { FieldHelp } from "./FieldHelp";

const text = "So viele Zeilen eines Absatzes stehen mindestens oben auf der neuen Seite.";

export function Closed() {
  return (
    <FieldHelp label="Hilfe zu Hurenkinder" text={text}>
      <TextField label="Hurenkinder" type="number" defaultValue={2} />
    </FieldHelp>
  );
}

export function Open() {
  return (
    <FieldHelp label="Hilfe zu Hurenkinder" text={text} defaultOpen>
      <TextField label="Hurenkinder" type="number" defaultValue={2} />
    </FieldHelp>
  );
}
