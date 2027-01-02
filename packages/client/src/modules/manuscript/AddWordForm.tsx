import { Plus } from "lucide-react";
import { useState } from "react";
import { IconButton, TextField } from "../../design";
import "./AddWordForm.css";

interface AddWordFormProps {
  label: string;
  labelHidden?: boolean;
  placeholder?: string;
  addLabel: string;
  hint?: string;
  maxLength?: number;
  disabled?: boolean;
  /** The field a sheet puts the caret into when it opens. */
  autofocus?: boolean;
  onAdd: (word: string) => void;
}

/** One field and a plus: how a word gets into a list. */
export function AddWordForm({ addLabel, autofocus, disabled, onAdd, ...field }: AddWordFormProps) {
  const [word, setWord] = useState("");
  return (
    <form
      className="add-term"
      onSubmit={(event) => {
        event.preventDefault();
        if (!word.trim()) return;
        onAdd(word.trim());
        setWord("");
      }}
    >
      <TextField
        {...field}
        data-autofocus={autofocus || undefined}
        fieldClassName="add-term__field"
        className="add-term__input"
        disabled={disabled}
        value={word}
        onChange={(event) => setWord(event.target.value)}
      />
      <IconButton
        type="submit"
        className="add-term__button"
        appearance="secondary"
        label={addLabel}
        icon={<Plus />}
        disabled={disabled}
      />
    </form>
  );
}
