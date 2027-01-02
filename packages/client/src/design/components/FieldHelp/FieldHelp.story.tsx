import { Checkbox } from "../../primitives/Checkbox";
import { TextField } from "../../primitives/TextField";
import { FieldHelp } from "./FieldHelp";

const text = "So viele Zeilen eines Absatzes stehen mindestens oben auf der neuen Seite.";

export function Closed() {
  return (
    <FieldHelp label="Hilfe zu Hurenkinder" text={text}>
      {(help) => <TextField label="Hurenkinder" actions={help} type="number" defaultValue={2} />}
    </FieldHelp>
  );
}

export function Open() {
  return (
    <FieldHelp label="Hilfe zu Hurenkinder" text={text} defaultOpen>
      {(help) => <TextField label="Hurenkinder" actions={help} type="number" defaultValue={2} />}
    </FieldHelp>
  );
}

export function BesideACheckbox() {
  return (
    <FieldHelp label="Hilfe zu Silbentrennung" text={text} defaultOpen>
      {(help) => <Checkbox label="Silbentrennung" actions={help} defaultChecked />}
    </FieldHelp>
  );
}
