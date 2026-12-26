// T-283 / T-281-F2: the closed list of packages/client/src/design/README.md, one fixture per
// entry. A test named after its ID is red without the scanner rule behind it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { analyzeCssDesignDebtSource } from "./css_design_debt.mjs";
import { analyzeDesignExceptionsSource, createFixedOverlayVisitor } from "./design_exceptions.mjs";
import { analyzeDesignSystemDebtSource, closeDesignSystemDebtParser } from "./design_system_debt.mjs";

const CASES = [
  {
    "id": "DS-01",
    "type": "tsx",
    "source": "export function C() {\n  return <div role=\"dialog\" />;\n}\n",
    "expect": [
      "C role role=\"dialog\""
    ]
  },
  {
    "id": "DS-02",
    "type": "tsx",
    "source": "export function C() {\n  return <div role=\"alertdialog\" />;\n}\n",
    "expect": [
      "C role role=\"alertdialog\""
    ]
  },
  {
    "id": "DS-03",
    "type": "tsx",
    "source": "export function C() {\n  return <div role=\"menu\" />;\n}\n",
    "expect": [
      "C role role=\"menu\""
    ]
  },
  {
    "id": "DS-04",
    "type": "tsx",
    "source": "export function C() {\n  return <div role=\"menuitem\" />;\n}\n",
    "expect": [
      "C role role=\"menuitem\""
    ]
  },
  {
    "id": "DS-05",
    "type": "tsx",
    "source": "export function C() {\n  return <div role=\"tooltip\" />;\n}\n",
    "expect": [
      "C role role=\"tooltip\""
    ]
  },
  {
    "id": "DS-06",
    "type": "tsx",
    "source": "export function C() {\n  return <div role=\"tablist\" />;\n}\n",
    "expect": [
      "C role role=\"tablist\""
    ]
  },
  {
    "id": "DS-07",
    "type": "tsx",
    "source": "export function C() {\n  return <div role=\"tab\" />;\n}\n",
    "expect": [
      "C role role=\"tab\""
    ]
  },
  {
    "id": "DS-08",
    "type": "tsx",
    "source": "export function C() {\n  return <div role=\"switch\" />;\n}\n",
    "expect": [
      "C role role=\"switch\""
    ]
  },
  {
    "id": "DS-09",
    "type": "tsx",
    "source": "export function C() {\n  return <div role=\"listbox\" />;\n}\n",
    "expect": [
      "C role role=\"listbox\""
    ]
  },
  {
    "id": "DS-10",
    "type": "tsx",
    "source": "export function C() {\n  return <div role=\"option\" />;\n}\n",
    "expect": [
      "C role role=\"option\""
    ]
  },
  {
    "id": "DS-11",
    "type": "tsx",
    "source": "export function C() {\n  return (\n    <>\n      <div role={open ? \"dialog\" : undefined} />\n      <div role={x || \"menu\"} />\n    </>\n  );\n}\n",
    "expect": [
      "C role role=\"dialog\"",
      "C role role=\"menu\""
    ]
  },
  {
    "id": "DS-12",
    "type": "tsx",
    "source": "export function C() {\n  return <a onClick={go}>x</a>;\n}\n",
    "expect": [
      "C anchor-button <a> as button"
    ]
  },
  {
    "id": "DS-13",
    "type": "tsx",
    "source": "export function C() {\n  return <a className=\"ui-button\">x</a>;\n}\n",
    "expect": [
      "C anchor-button <a> as button"
    ]
  },
  {
    "id": "DS-14",
    "type": "tsx",
    "source": "export function C() {\n  return <div style={{ color: \"#ff0000\" }} />;\n}\n",
    "expect": [
      "C inline-style style:color"
    ]
  },
  {
    "id": "DS-15",
    "type": "tsx",
    "source": "export function C() {\n  return <div style={{ background: tone }} />;\n}\n",
    "expect": [
      "C inline-style style:background"
    ]
  },
  {
    "id": "DS-16",
    "type": "tsx",
    "source": "export function C() {\n  return <div style={{ \"--tone\": \"red\" }} />;\n}\n",
    "expect": [
      "C inline-style style:--tone"
    ]
  },
  {
    "id": "DS-17",
    "type": "tsx",
    "source": "export function C() {\n  return <div style={{ border: \"1px solid #ff0000\", borderTop: `1px solid ${\"a\"} red` }} />;\n}\n",
    "expect": [
      "C inline-style style:border,borderTop"
    ]
  },
  {
    "id": "DS-18",
    "type": "tsx",
    "source": "export function C() {\n  return <div style={{ outline: \"2px solid red\" }} />;\n}\n",
    "expect": [
      "C inline-style style:outline"
    ]
  },
  {
    "id": "DS-19",
    "type": "tsx",
    "source": "export function C() {\n  return <div style={{ boxShadow: \"0 0 4px rgba(0,0,0,0.3)\" }} />;\n}\n",
    "expect": [
      "C inline-style style:boxShadow"
    ]
  },
  {
    "id": "DS-20",
    "type": "tsx",
    "source": "export function C() {\n  return <div style={{ textShadow: \"0 0 2px black\" }} />;\n}\n",
    "expect": [
      "C inline-style style:textShadow"
    ]
  },
  {
    "id": "DS-21",
    "type": "tsx",
    "source": "export function C() {\n  return <div style={{ padding: \"12px\" }} />;\n}\n",
    "expect": [
      "C inline-style style:padding"
    ]
  },
  {
    "id": "DS-22",
    "type": "tsx",
    "source": "export function C() {\n  return <div style={{ gap: 4 }} />;\n}\n",
    "expect": [
      "C inline-style style:gap"
    ]
  },
  {
    "id": "DS-23",
    "type": "tsx",
    "source": "export function A() {\n  const style = { top: 0 };\n  return <div style={style} />;\n}\nexport function C() {\n  const style = { color: \"#ff0000\" };\n  return <div style={style} />;\n}\n",
    "expect": [
      "C inline-style style:color"
    ]
  },
  {
    "id": "DS-24",
    "type": "tsx",
    "source": "const BOX = { color: \"#ff0000\" };\nexport function C() {\n  return <div style={BOX} />;\n}\n",
    "expect": [
      "C inline-style style:color"
    ]
  },
  {
    "id": "DS-25",
    "type": "tsx",
    "source": "export function C() {\n  const one = { color: \"#ff0000\" };\n  return <div style={flat ? { gap: 0 } : one} />;\n}\n",
    "expect": [
      "C inline-style style:color"
    ]
  },
  {
    "id": "DS-26",
    "type": "tsx",
    "source": "export function C() {\n  return <div style={{ position: \"fixed\" }} />;\n}\n",
    "expect": [
      "C fixed-overlay position: fixed"
    ]
  },
  {
    "id": "DS-27",
    "type": "tsx",
    "source": "export function C() {\n  return [createPortal(a, b), ReactDOM.createPortal(a, b)];\n}\n",
    "expect": [
      "C portal createPortal",
      "C portal createPortal"
    ]
  },
  {
    "id": "DS-28",
    "type": "css",
    "source": ".a {\n  position: fixed;\n}\n",
    "expect": [
      ".a fixed-overlay position: fixed"
    ]
  },
  {
    "id": "DS-29",
    "type": "css",
    "source": ".a[data-x=\"$&\"] {\n  & .b {\n    position: fixed;\n  }\n}\n",
    "expect": [
      ".a[data-x=\"$&\"] .b fixed-overlay position: fixed"
    ]
  }
];

// Near a seen spelling and no deviation: a parameter that shadows a name, tokens, no colour.
const QUIET = "const ROLE = \"presentation\";\nexport function A() {\n  const style = { color: \"#ff0000\" };\n  return style;\n}\nexport function C({ style }) {\n  return <div style={style} role={ROLE} />;\n}\nexport function D() {\n  return <div style={{ border: \"1px solid var(--line)\", outline: \"none\", color: \"var(--ink)\", margin: 0 }} />;\n}\n";

const root = mkdtempSync(join(tmpdir(), "quiltor-design-list-"));
mkdirSync(root, { recursive: true });
after(() => {
  closeDesignSystemDebtParser();
  rmSync(root, { recursive: true, force: true });
});

function findings(name, type, source) {
  const found = [];
  if (type === "css") {
    const visitor = createFixedOverlayVisitor(name, found);
    analyzeCssDesignDebtSource({ file: name, source, visitor });
  } else {
    const file = join(root, `${name}.tsx`);
    writeFileSync(file, source, "utf8");
    analyzeDesignSystemDebtSource({
      file,
      source,
      onSourceFile: (sourceFile) => {
        found.push(...analyzeDesignExceptionsSource({ file: name, sourceFile }));
      },
    });
  }
  return found.map(({ symbol, kind, pattern }) => `${symbol} ${kind} ${pattern}`).sort();
}

for (const { id, type, source, expect } of CASES) {
  test(`seen: ${id}`, () => {
    assert.deepEqual(findings(id, type, source), [...expect].sort());
  });
}

test("a shadowing parameter, tokens and colourless values are not findings", () => {
  assert.deepEqual(findings("quiet", "tsx", QUIET), []);
});

test("every entry of the documented list has a fixture, and every fixture an entry", () => {
  const doc = readFileSync(
    new URL("../../packages/client/src/design/README.md", import.meta.url),
    "utf8",
  );
  const listed = [...doc.matchAll(/^\| (DS-\d\d) +\|/gm)].map((m) => m[1]);
  assert.deepEqual(listed.sort(), CASES.map((item) => item.id).sort());
});
