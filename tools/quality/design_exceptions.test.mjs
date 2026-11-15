import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { analyzeCssDesignDebtSource } from "./css_design_debt.mjs";
import {
  analyzeDesignExceptionsSource,
  createFixedOverlayVisitor,
  designExceptionKinds,
} from "./design_exceptions.mjs";
import {
  analyzeDesignSystemDebtSource,
  closeDesignSystemDebtParser,
  discoverDesignSystemDebtFiles,
  scanDesignSystemDebt,
} from "./design_system_debt.mjs";
import { reconcileRegister } from "./register.mjs";

const fixtureRoot = mkdtempSync(join(tmpdir(), "quiltor-design-exceptions-"));
let sequence = 0;

after(() => {
  closeDesignSystemDebtParser();
  rmSync(fixtureRoot, { recursive: true, force: true });
});

function analyze(source) {
  sequence += 1;
  const file = resolve(fixtureRoot, "source", `Fixture${sequence}.tsx`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source, "utf8");
  let tree;
  analyzeDesignSystemDebtSource({
    file,
    source,
    onSourceFile: (sourceFile) => {
      tree = sourceFile;
    },
  });
  return analyzeDesignExceptionsSource({ file: "Fixture.tsx", sourceFile: tree }).map(
    ({ symbol, kind, pattern }) => `${symbol} ${kind} ${pattern}`,
  );
}

function css(source) {
  const findings = [];
  analyzeCssDesignDebtSource({
    file: "x.css",
    source,
    visitor: createFixedOverlayVisitor("x.css", findings),
  });
  return findings.map(({ symbol, line }) => `${symbol} @${line}`);
}

test("roles the design system owns count, literal or in a conditional", () => {
  assert.deepEqual(
    analyze(`
export function Picker({ open }: { open: boolean }) {
  return (
    <div role="listbox">
      <Button role="option" />
      <div role={open ? "dialog" : undefined} />
      <div role="presentation" />
    </div>
  );
}
`),
    ['Picker role role="listbox"', 'Picker role role="option"', 'Picker role role="dialog"'],
  );
});

test("a role in a selector string is not a finding", () => {
  assert.deepEqual(
    analyze(`
export const OPEN = '[role="dialog"]';
export function find() {
  return document.querySelector('[role="menu"]');
}
`),
    [],
  );
});

test("an anchor used as a button counts, a link does not", () => {
  assert.deepEqual(
    analyze(`
export function Links() {
  return (
    <>
      <a onClick={() => undefined}>x</a>
      <a className="ui-button primary" href="#">y</a>
      <a href="/help">help</a>
    </>
  );
}
`),
    ["Links anchor-button <a> as button", "Links anchor-button <a> as button"],
  );
});

test("inline styles count by value: fixed colours and lengths, computed colours", () => {
  assert.deepEqual(
    analyze(`
import type { CSSProperties } from "react";
const local = { color: "#fff" } as CSSProperties;
export const Box = memo(function BoxInner({ tint }: { tint: string }) {
  return (
    <>
      <div style={{ background: "var(--surface)", margin: 0 }} />
      <div style={{ color: "#fff", padding: "4px" }} />
      <rect style={{ fill: tint, strokeWidth: 2 }} />
      <div style={{ left: 10, top: tint, width: "40px", transform: "scale(2)" }} />
      <div style={{ "--edge-bg": tint, "--pin-font": "12px" } as CSSProperties} />
      <div style={{ "--accent": "#123456" } as CSSProperties} />
      <div style={local} />
    </>
  );
});
`),
    [
      "Box inline-style style:color,padding",
      "Box inline-style style:fill",
      "Box inline-style style:--accent",
      "Box inline-style style:color",
    ],
  );
});

test("position fixed in an inline style is an own overlay, other positions are not", () => {
  assert.deepEqual(
    analyze(`
const sheet = { position: "fixed", inset: 0 } as const;
export function Probe({ open }: { open: boolean }) {
  return (
    <>
      <div style={{ position: "fixed", inset: 0, zIndex: 999 }} />
      <div style={{ position: open ? "fixed" : "static" }} />
      <div style={sheet} />
      <div style={{ position: "absolute" }} />
      <div style={{ position: "sticky", top: 0 }} />
    </>
  );
}
`),
    [
      "Probe fixed-overlay position: fixed",
      "Probe fixed-overlay position: fixed",
      "Probe fixed-overlay position: fixed",
    ],
  );
});

test("createPortal counts in the component that calls it", () => {
  assert.deepEqual(
    analyze(`
import { createPortal } from "react-dom";
export function Menu() {
  return createPortal(<div />, document.body);
}
export default function () {
  return ReactDOM.createPortal(<div />, document.body);
}
`),
    ["Menu portal createPortal", "default portal createPortal"],
  );
});

test("position: fixed counts in its full selector chain, through @media and nesting", () => {
  assert.deepEqual(
    css(`
/* position: fixed in a comment does not count */
.drawer {
  position: fixed;
  inset: 0;
}
.panel {
  position: relative;
  & .panel__menu {
    position: fixed;
  }
  .panel__tip {
    position: fixed;
  }
}
@media (max-width: 600px) {
  .sheet { color: red; position: fixed; }
}
`),
    [".drawer @4", ".panel .panel__menu @10", ".panel .panel__tip @13", ".sheet @17"],
  );
});

test("the visitor leaves the CSS debt count unchanged", () => {
  const source = ".x button { position: fixed; }\n.y { color: red; }\n";
  const without = analyzeCssDesignDebtSource({ file: "x.css", source });
  const withVisitor = analyzeCssDesignDebtSource({
    file: "x.css",
    source,
    visitor: createFixedOverlayVisitor("x.css", []),
  });
  assert.deepEqual(withVisitor, without);
  assert.deepEqual(without, { nativeTypeSelectors: { button: 1 } });
});

test("design/ is outside the scope, so its components never count", () => {
  const root = mkdtempSync(join(tmpdir(), "quiltor-design-scope-"));
  try {
    for (const path of [
      "packages/client/src/app/App.tsx",
      "packages/client/src/modules/m/Menu.tsx",
      "packages/client/src/shared/s.ts",
      "packages/client/src/design/Dialog.tsx",
    ]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(
        join(root, path),
        'import { createPortal } from "react-dom";\nexport const X = () => createPortal(null, document.body);\n',
      );
    }
    const seen = [];
    scanDesignSystemDebt(root, {
      onSourceFile: (path, sourceFile) => {
        seen.push(...analyzeDesignExceptionsSource({ file: path, sourceFile }));
      },
    });
    assert.equal(discoverDesignSystemDebtFiles(root).length, 3);
    assert.deepEqual(seen.map((finding) => finding.file).sort(), [
      "packages/client/src/app/App.tsx",
      "packages/client/src/modules/m/Menu.tsx",
      "packages/client/src/shared/s.ts",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unregistered exception, an orphaned entry and the baseline all fail", () => {
  const finding = {
    file: "packages/client/src/modules/m/Menu.tsx",
    symbol: "Menu",
    kind: "portal",
    pattern: "createPortal",
    line: 3,
  };
  const entry = {
    ...finding,
    count: 1,
    reason: "Fixture reason sentence.",
    decision: "use-existing-later",
  };
  delete entry.line;
  const baseline = Object.fromEntries(designExceptionKinds.map((kind) => [kind, 0]));
  const run = (findings, entries, base) =>
    reconcileRegister({
      findings,
      register: { baseline: { ...baseline, ...base }, entries },
      kinds: designExceptionKinds,
    }).violations.map((item) => item.type);
  assert.deepEqual(run([finding], [entry], { portal: 1 }), []);
  assert.deepEqual(run([finding], [], {}), ["unregistered"]);
  assert.deepEqual(run([], [entry], { portal: 1 }), ["orphaned"]);
  assert.deepEqual(run([finding], [entry], { portal: 2 }), ["baseline-below"]);
});
