import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Select } from "../Select";
import { TextArea } from "../TextArea";
import { TextField } from "../TextField";

afterEach(cleanup);

describe("the hidden label of a control with its own field", () => {
  it.each([
    ["TextField", <TextField key="field" label="Suche" labelHidden />, "textbox"],
    ["TextArea", <TextArea key="area" label="Suche" labelHidden />, "textbox"],
    [
      "Select",
      <Select key="select" label="Suche" labelHidden>
        <option>Alle</option>
      </Select>,
      "combobox",
    ],
  ])("%s names the control and shows no label", (_name, control, role) => {
    render(control);

    expect(screen.getByRole(role, { name: "Suche" })).toBeInTheDocument();
    expect(screen.getByText("Suche")).toHaveClass("sr-only");
  });
});
