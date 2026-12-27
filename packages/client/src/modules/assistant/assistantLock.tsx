import { createContext, type ReactNode, useContext } from "react";

/** Whether the drawer waits for a model (T-288): dimmed, readable, nothing to send or change. */
const Locked = createContext(false);
export const LockProvider = Locked.Provider;
export const useLocked = () => useContext(Locked);

/** What sends or changes: disabled together while the drawer is locked, and laid out as before. */
export function Lockable({ children }: { children: ReactNode }) {
  return (
    <fieldset className="assistant-lock" disabled={useLocked()}>
      {children}
    </fieldset>
  );
}
