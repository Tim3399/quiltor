import { ProgressBar } from "./ProgressBar";

export function Determinate() {
  return <ProgressBar label="Kapitel verarbeitet" value={7} max={12} showValue />;
}

export function Active() {
  return <ProgressBar label="Liest: Der Hafen. Teil 2 von etwa 3" value={1} max={3} active />;
}

export function Complete() {
  return <ProgressBar label="Installation abgeschlossen" value={100} showValue />;
}

export function Indeterminate() {
  return <ProgressBar label="Modell wird vorbereitet" />;
}
