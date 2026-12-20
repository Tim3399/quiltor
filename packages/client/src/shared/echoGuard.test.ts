import { describe, expect, it } from "vitest";
import { EchoGuard, fingerprint, MAX_OPEN_REPORTS, REPORT_AGAIN_MS } from "./echoGuard";

describe("EchoGuard", () => {
  it("tells an own text from one that comes from outside", () => {
    const guard = new EchoGuard();
    guard.report("a");
    guard.report("ab");
    expect(guard.settle("a")).toBe(true);
    expect(guard.pending).toBe(true);
    expect(guard.settle("ab")).toBe(true);
    expect(guard.pending).toBe(false);
    expect(guard.settle("ab")).toBe(false);
  });

  it("forgets every open report when a text comes from outside", () => {
    const guard = new EchoGuard();
    guard.report("a");
    expect(guard.settle("ganz anders")).toBe(false);
    expect(guard.pending).toBe(false);
  });

  it("settles up to the earliest match of a text reported twice", () => {
    const guard = new EchoGuard();
    for (const text of ["ab", "a", "ab"]) guard.report(text);
    expect(guard.settle("ab")).toBe(true);
    expect(guard.settle("a")).toBe(true);
    expect(guard.pending).toBe(true);
    expect(guard.settle("ab")).toBe(true);
    expect(guard.pending).toBe(false);
  });

  it("does not wait for a report that changed no text", () => {
    const guard = new EchoGuard();
    guard.report("a");
    guard.report("a");
    guard.settle("a");
    expect(guard.pending).toBe(false);
  });

  it("sees two swapped characters as two texts", () => {
    expect(fingerprint("Straße")).not.toBe(fingerprint("Strßae"));
  });

  it("keeps a bounded number of reports, the newest ones", () => {
    const guard = new EchoGuard();
    for (let index = 0; index <= MAX_OPEN_REPORTS; index += 1) guard.report(`text ${index}`);
    expect(guard.settle(`text ${MAX_OPEN_REPORTS}`)).toBe(true);
    for (let index = 0; index <= MAX_OPEN_REPORTS; index += 1) guard.report(`text ${index}`);
    expect(guard.settle("text 0")).toBe(false);
  });

  it("checks for a missing text before the autosave delay of 800 ms is over", () => {
    expect(REPORT_AGAIN_MS).toBeLessThan(800);
  });
});
