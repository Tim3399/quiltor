// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the fixtures are source text
// T-281-F2: the closed list of docs/quality/platform-branches.md, one fixture per entry. A test
// named after its ID is red without the scanner rule behind it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { findingText, holdsSpelling } from "./lib/fixture_spellings.mjs";
import { SCANNER_BY_EXTENSION, scanPlatformBranches } from "./platform_branches.mjs";

const CASES = [
  {
    id: "JS-01",
    files: {
      "js/js-01.mjs": "export function f() {\n  return process.platform;\n}\n",
    },
    expect: ["js/js-01.mjs f os process.platform"],
  },
  {
    id: "JS-02",
    files: {
      "js/js-02.mjs": "export function f() {\n  return process.arch;\n}\n",
    },
    expect: ["js/js-02.mjs f cpu-arch process.arch"],
  },
  {
    id: "JS-03",
    files: {
      "js/js-03.mjs": "export function f() {\n  return navigator.platform;\n}\n",
    },
    expect: ["js/js-03.mjs f os navigator.platform"],
  },
  {
    id: "JS-04",
    files: {
      "js/js-04.mjs": "export function f() {\n  return navigator.userAgent;\n}\n",
    },
    expect: ["js/js-04.mjs f os navigator.userAgent"],
  },
  {
    id: "JS-05",
    files: {
      "js/js-05.mjs": "export function f() {\n  return navigator.userAgentData;\n}\n",
    },
    expect: ["js/js-05.mjs f os navigator.userAgentData"],
  },
  {
    id: "JS-06",
    files: {
      "js/js-06.ts":
        "export function f() {\n  return (navigator as { userAgentData?: string }).userAgentData ?? (navigator!).platform;\n}\n",
    },
    expect: ["js/js-06.ts f os navigator.platform", "js/js-06.ts f os navigator.userAgentData"],
  },
  {
    id: "JS-07",
    files: {
      "js/js-07.mjs": "export function f() {\n  return globalThis.navigator?.userAgent;\n}\n",
    },
    expect: ["js/js-07.mjs f os navigator.userAgent"],
  },
  {
    id: "JS-08",
    files: {
      "js/js-08.mjs":
        "export function f(x) {\n  const { platform, arch } = process;\n  return [platform, arch];\n}\n",
      "js/js-08-nested.mjs":
        "export function f(x) {\n  const { env: { HOME }, platform } = process;\n  return [HOME, platform];\n}\n",
    },
    expect: [
      "js/js-08.mjs f os process.platform",
      "js/js-08.mjs f cpu-arch process.arch",
      "js/js-08-nested.mjs f os process.platform",
    ],
  },
  {
    id: "JS-09",
    files: {
      "js/js-09.mjs":
        "export function f(x) {\n  const { userAgentData } = navigator;\n  return userAgentData;\n}\n",
      "js/js-09-chain.mjs":
        "export function f(x) {\n  const { userAgentData } = self.navigator;\n  return userAgentData;\n}\n",
    },
    expect: [
      "js/js-09.mjs f os navigator.userAgentData",
      "js/js-09-chain.mjs f os navigator.userAgentData",
    ],
  },
  {
    id: "JS-10",
    files: {
      "js/js-10.mjs":
        'import { platform } from "node:process";\nexport function f() {\n  return platform;\n}\n',
    },
    expect: ["js/js-10.mjs f os process.platform"],
  },
  {
    id: "JS-11",
    files: {
      "js/js-11.mjs":
        'import * as proc from "node:process";\nexport function f(x) {\n  return proc.arch;\n}\n',
      "js/js-11-default.mjs":
        'import proc from "node:process";\nexport function f(x) {\n  return proc.platform;\n}\n',
    },
    expect: ["js/js-11.mjs f cpu-arch process.arch", "js/js-11-default.mjs f os process.platform"],
  },
  {
    id: "JS-12",
    files: {
      "js/js-12.mjs":
        'import os from "node:os";\nexport function f(x) {\n  return os.platform();\n}\n',
      "js/js-12-bare.mjs":
        'import os from "os";\nexport function f(x) {\n  return os.platform();\n}\n',
    },
    expect: ["js/js-12.mjs f os os.platform()", "js/js-12-bare.mjs f os os.platform()"],
  },
  {
    id: "JS-13",
    files: {
      "js/js-13.mjs": 'import os from "node:os";\nexport function f(x) {\n  return os.type();\n}\n',
      "js/js-13-bare.mjs": 'import os from "os";\nexport function f(x) {\n  return os.type();\n}\n',
    },
    expect: ["js/js-13.mjs f os os.type()", "js/js-13-bare.mjs f os os.type()"],
  },
  {
    id: "JS-14",
    files: {
      "js/js-14.mjs": 'import os from "node:os";\nexport function f(x) {\n  return os.arch();\n}\n',
      "js/js-14-bare.mjs": 'import os from "os";\nexport function f(x) {\n  return os.arch();\n}\n',
    },
    expect: ["js/js-14.mjs f cpu-arch os.arch()", "js/js-14-bare.mjs f cpu-arch os.arch()"],
  },
  {
    id: "JS-15",
    files: {
      "js/js-15.mjs":
        'import os from "node:os";\nexport function f(x) {\n  return os.machine();\n}\n',
      "js/js-15-bare.mjs":
        'import os from "os";\nexport function f(x) {\n  return os.machine();\n}\n',
    },
    expect: ["js/js-15.mjs f cpu-arch os.machine()", "js/js-15-bare.mjs f cpu-arch os.machine()"],
  },
  {
    id: "JS-16",
    files: {
      "js/js-16.cjs":
        'const { arch } = require("node:os");\nexport function f(x) {\n  return arch();\n}\n',
      "js/js-16-bound.cjs":
        'const os = require("node:os");\nexport function f(x) {\n  return os.type();\n}\n',
    },
    expect: ["js/js-16.cjs f cpu-arch os.arch()", "js/js-16-bound.cjs f os os.type()"],
  },
  {
    id: "JS-17",
    files: {
      "js/js-17.ts": "export function f(x) {\n  return globalThis.window.pywebview?.api;\n}\n",
      "js/js-17-bare.ts": "export function f(x) {\n  return pywebview;\n}\n",
    },
    expect: [
      "js/js-17.ts f desktop-vs-browser pywebview",
      "js/js-17-bare.ts f desktop-vs-browser pywebview",
    ],
  },
  {
    id: "JS-18",
    files: {
      "js/js-18.mjs":
        'const SAME = process.platform === "win32";\nconst NOT = !process.platform;\nconst PICK = process.platform ? 1 : 2;\nconst SIZE = process.platform.length;\nexport function useSAME() {\n  return SAME;\n}\nexport function useNOT() {\n  return NOT;\n}\nexport function usePICK() {\n  return PICK;\n}\nexport function useSIZE() {\n  return SIZE;\n}\n',
    },
    expect: [
      "js/js-18.mjs SAME os process.platform",
      "js/js-18.mjs NOT os process.platform",
      "js/js-18.mjs PICK os process.platform",
      "js/js-18.mjs SIZE os process.platform",
      "js/js-18.mjs useSAME os ref:SAME",
      "js/js-18.mjs useNOT os ref:NOT",
      "js/js-18.mjs usePICK os ref:PICK",
      "js/js-18.mjs useSIZE os ref:SIZE",
    ],
  },
  {
    id: "JS-19",
    files: {
      "js/js-19.mjs":
        'import os from "node:os";\nconst HELD = os.platform();\nexport function f() {\n  return HELD;\n}\n',
    },
    expect: ["js/js-19.mjs HELD os os.platform()", "js/js-19.mjs f os ref:HELD"],
  },
  {
    id: "JS-20",
    files: {
      "js/js-20.mjs":
        'const TEMPLATE = `${process.platform}-x`;\nconst JOINED = process.platform + "-x";\nexport function useTEMPLATE() {\n  return TEMPLATE;\n}\nexport function useJOINED() {\n  return JOINED;\n}\n',
    },
    expect: [
      "js/js-20.mjs TEMPLATE os process.platform",
      "js/js-20.mjs JOINED os process.platform",
      "js/js-20.mjs useTEMPLATE os ref:TEMPLATE",
      "js/js-20.mjs useJOINED os ref:JOINED",
    ],
  },
  {
    id: "JS-21",
    files: {
      "js/js-21.mjs":
        'const LOWER = process.platform.toLowerCase();\nconst UPPER = process.platform.toUpperCase();\nconst STARTS = process.platform.startsWith("w");\nconst ENDS = process.platform.endsWith("2");\nconst HAS = process.platform.includes("win");\nconst TESTED = /win/.test(process.platform);\nexport function useLOWER() {\n  return LOWER;\n}\nexport function useUPPER() {\n  return UPPER;\n}\nexport function useSTARTS() {\n  return STARTS;\n}\nexport function useENDS() {\n  return ENDS;\n}\nexport function useHAS() {\n  return HAS;\n}\nexport function useTESTED() {\n  return TESTED;\n}\n',
    },
    expect: [
      "js/js-21.mjs LOWER os process.platform",
      "js/js-21.mjs UPPER os process.platform",
      "js/js-21.mjs STARTS os process.platform",
      "js/js-21.mjs ENDS os process.platform",
      "js/js-21.mjs HAS os process.platform",
      "js/js-21.mjs TESTED os process.platform",
      "js/js-21.mjs useLOWER os ref:LOWER",
      "js/js-21.mjs useUPPER os ref:UPPER",
      "js/js-21.mjs useSTARTS os ref:STARTS",
      "js/js-21.mjs useENDS os ref:ENDS",
      "js/js-21.mjs useHAS os ref:HAS",
      "js/js-21.mjs useTESTED os ref:TESTED",
    ],
  },
  {
    id: "JS-22",
    files: {
      "js/js-22/def.mjs": 'export const IS_X = process.platform === "win32";\n',
      "js/js-22/use.mjs":
        'import { IS_X as win } from "./def";\nexport function f() {\n  return win;\n}\n',
      "js/js-22/plain.mjs":
        'import { IS_X } from "./def";\nexport function f() {\n  return IS_X;\n}\n',
    },
    expect: [
      "js/js-22/def.mjs IS_X os process.platform",
      "js/js-22/use.mjs f os ref:IS_X",
      "js/js-22/plain.mjs f os ref:IS_X",
    ],
  },
  {
    id: "JS-23",
    files: {
      "js/js-23/def.mjs": 'export const IS_X = process.platform === "win32";\n',
      "js/js-23/use.mjs":
        'import * as shared from "./def";\nexport function f() {\n  return shared.IS_X;\n}\n',
    },
    expect: ["js/js-23/def.mjs IS_X os process.platform", "js/js-23/use.mjs f os ref:IS_X"],
  },
  {
    id: "JS-24",
    files: {
      "js/js-24/def.mjs": 'export const IS_X = process.platform === "win32";\n',
      "js/js-24/use.mjs":
        'import { IS_X } from "./barrel";\nexport function f() {\n  return IS_X;\n}\n',
      "js/js-24/barrel.mjs": 'export * from "./def";\n',
    },
    expect: ["js/js-24/def.mjs IS_X os process.platform", "js/js-24/use.mjs f os ref:IS_X"],
  },
  {
    id: "JS-25",
    files: {
      "js/js-25/def.mjs": 'export const IS_X = process.platform === "win32";\n',
      "js/js-25/use.mjs":
        'import { OTHER } from "./outer";\nexport function f() {\n  return OTHER;\n}\n',
      "js/js-25/inner.mjs": 'export { IS_X as MID } from "./def";\n',
      "js/js-25/outer.mjs": 'export { MID as OTHER } from "./inner";\n',
    },
    expect: ["js/js-25/def.mjs IS_X os process.platform", "js/js-25/use.mjs f os ref:OTHER"],
  },
  {
    id: "JS-26",
    files: {
      "js/js-26/def.mjs": 'export const IS_X = process.platform === "win32";\n',
      "js/js-26/use.mjs":
        'import { IS_X } from "./again";\nexport function f() {\n  return IS_X;\n}\n',
      "js/js-26/again.mjs": 'import { IS_X } from "./def";\nexport { IS_X };\n',
    },
    expect: ["js/js-26/def.mjs IS_X os process.platform", "js/js-26/use.mjs f os ref:IS_X"],
  },
  {
    id: "JS-27",
    files: {
      "js/js-27/def.mjs": 'export const IS_X = process.platform === "win32";\n',
      "js/js-27/use.mjs":
        'import { $WIN } from "./dollar";\nexport function f() {\n  return $WIN;\n}\n',
      "js/js-27/dollar.mjs": 'export const $WIN = process.platform === "win32";\n',
    },
    expect: [
      "js/js-27/def.mjs IS_X os process.platform",
      "js/js-27/use.mjs f os ref:$WIN",
      "js/js-27/dollar.mjs $WIN os process.platform",
    ],
  },
  {
    id: "JS-28",
    files: {
      "ext/ts.ts": 'export const X_ts = process.arch === "x64";\n',
      "ext/tsx.tsx": 'export const X_tsx = process.arch === "x64";\n',
      "ext/mts.mts": 'export const X_mts = process.arch === "x64";\n',
      "ext/cts.cts": 'export const X_cts = process.arch === "x64";\n',
      "ext/js.js": 'export const X_js = process.arch === "x64";\n',
      "ext/jsx.jsx": 'export const X_jsx = process.arch === "x64";\n',
      "ext/mjs.mjs": 'export const X_mjs = process.arch === "x64";\n',
      "ext/cjs.cjs": 'export const X_cjs = process.arch === "x64";\n',
      "ext/use.ts":
        'import { X_ts } from "./ts.js";\nimport { X_tsx } from "./tsx.js";\nimport { X_mts } from "./mts.mjs";\nimport { X_cts } from "./cts.cjs";\nimport { X_js } from "./js.js";\nimport { X_jsx } from "./jsx";\nimport { X_mjs } from "./mjs.mjs";\nimport { X_cjs } from "./cjs.cjs";\nexport function use_ts() {\n  return X_ts;\n}\nexport function use_tsx() {\n  return X_tsx;\n}\nexport function use_mts() {\n  return X_mts;\n}\nexport function use_cts() {\n  return X_cts;\n}\nexport function use_js() {\n  return X_js;\n}\nexport function use_jsx() {\n  return X_jsx;\n}\nexport function use_mjs() {\n  return X_mjs;\n}\nexport function use_cjs() {\n  return X_cjs;\n}\n',
    },
    expect: [
      "ext/ts.ts X_ts cpu-arch process.arch",
      "ext/use.ts use_ts cpu-arch ref:X_ts",
      "ext/tsx.tsx X_tsx cpu-arch process.arch",
      "ext/use.ts use_tsx cpu-arch ref:X_tsx",
      "ext/mts.mts X_mts cpu-arch process.arch",
      "ext/use.ts use_mts cpu-arch ref:X_mts",
      "ext/cts.cts X_cts cpu-arch process.arch",
      "ext/use.ts use_cts cpu-arch ref:X_cts",
      "ext/js.js X_js cpu-arch process.arch",
      "ext/use.ts use_js cpu-arch ref:X_js",
      "ext/jsx.jsx X_jsx cpu-arch process.arch",
      "ext/use.ts use_jsx cpu-arch ref:X_jsx",
      "ext/mjs.mjs X_mjs cpu-arch process.arch",
      "ext/use.ts use_mjs cpu-arch ref:X_mjs",
      "ext/cjs.cjs X_cjs cpu-arch process.arch",
      "ext/use.ts use_cjs cpu-arch ref:X_cjs",
    ],
  },
  {
    id: "PY-01",
    files: {
      "py/py_01.py": "import sys\ndef f(x=None):\n    return sys.platform\n",
    },
    expect: ["py/py_01.py f os sys.platform"],
  },
  {
    id: "PY-02",
    files: {
      "py/py_02.py": "import os\ndef f(x=None):\n    return os.name\n",
    },
    expect: ["py/py_02.py f os os.name"],
  },
  {
    id: "PY-03",
    files: {
      "py/py_03.py":
        "from sys import platform\nfrom os import name as n\ndef f(x=None):\n    return platform, n\n",
    },
    expect: ["py/py_03.py f os os.name", "py/py_03.py f os sys.platform"],
  },
  {
    id: "PY-04",
    files: {
      "py/py_04.py": "import platform\ndef f(x=None):\n    return platform.system()\n",
    },
    expect: ["py/py_04.py f os platform.system()"],
  },
  {
    id: "PY-05",
    files: {
      "py/py_05.py": "import platform\ndef f(x=None):\n    return platform.mac_ver()\n",
    },
    expect: ["py/py_05.py f os platform.mac_ver()"],
  },
  {
    id: "PY-06",
    files: {
      "py/py_06.py": "import platform\ndef f(x=None):\n    return platform.win32_ver()\n",
    },
    expect: ["py/py_06.py f os platform.win32_ver()"],
  },
  {
    id: "PY-07",
    files: {
      "py/py_07.py": "import platform\ndef f(x=None):\n    return platform.uname()\n",
    },
    expect: ["py/py_07.py f os platform.uname()"],
  },
  {
    id: "PY-08",
    files: {
      "py/py_08.py": "import os\ndef f(x=None):\n    return os.uname()\n",
    },
    expect: ["py/py_08.py f os os.uname()"],
  },
  {
    id: "PY-09",
    files: {
      "py/py_09.py": "import platform\ndef f(x=None):\n    return platform.machine()\n",
    },
    expect: ["py/py_09.py f cpu-arch platform.machine()"],
  },
  {
    id: "PY-10",
    files: {
      "py/py_10.py": "from platform import system\ndef f(x=None):\n    return system()\n",
    },
    expect: ["py/py_10.py f os platform.system()"],
  },
  {
    id: "PY-11",
    files: {
      "py/py_11.py": "import webview\ndef f(x=None):\n    return webview.guilib.renderer\n",
    },
    expect: ["py/py_11.py f webview-engine webview.guilib"],
  },
  {
    id: "PY-12",
    files: {
      "py/py_12.py": "import webview\ndef f(x=None):\n    return webview.platform\n",
    },
    expect: ["py/py_12.py f webview-engine webview.platform"],
  },
  {
    id: "PY-13",
    files: {
      "py/py_13.py": "def f(x=None):\n    return IS_MAC\n",
    },
    expect: ["py/py_13.py f os IS_MAC"],
  },
  {
    id: "PY-14",
    files: {
      "py/py_14.py": "def f(x=None):\n    return IS_WINDOWS\n",
    },
    expect: ["py/py_14.py f os IS_WINDOWS"],
  },
  {
    id: "PY-15",
    files: {
      "py/py_15.py": "def f(x=None):\n    return IS_LINUX\n",
    },
    expect: ["py/py_15.py f os IS_LINUX"],
  },
  {
    id: "PY-16",
    files: {
      "py/py_16.py":
        "from quiltor.infrastructure.platform import system\ndef f(x=None):\n    return system.os_name()\n",
    },
    expect: ["py/py_16.py f os os_name()"],
  },
  {
    id: "PY-17",
    files: {
      "py/py_17.py":
        "from quiltor.infrastructure.platform import system\ndef f(x=None):\n    return system.machine_arch()\n",
    },
    expect: ["py/py_17.py f cpu-arch machine_arch()"],
  },
  {
    id: "PY-18",
    files: {
      "py/py_18.py":
        "from quiltor.infrastructure.platform import system\ndef f(x=None):\n    return system.is_apple_silicon()\n",
    },
    expect: ["py/py_18.py f cpu-arch is_apple_silicon()"],
  },
  {
    id: "PY-19",
    files: {
      "py/py_19.py":
        "from quiltor.infrastructure.platform.runtime_target import current_target, HostKind, PlatformKind, Architecture, ProcessRole\ndef same(x=None):\n    return x is ProcessRole.DESKTOP\n\n\ndef equal(x=None):\n    return x == ProcessRole.DESKTOP\n\n\ndef differs(x=None):\n    return x != ProcessRole.DESKTOP\n\n\ndef within(x=None):\n    return x in (ProcessRole.DESKTOP,)\n\n\n",
    },
    expect: [
      "py/py_19.py same desktop-vs-browser ProcessRole comparison",
      "py/py_19.py equal desktop-vs-browser ProcessRole comparison",
      "py/py_19.py differs desktop-vs-browser ProcessRole comparison",
      "py/py_19.py within desktop-vs-browser ProcessRole comparison",
    ],
  },
  {
    id: "PY-20",
    files: {
      "py/py_20.py":
        "from quiltor.infrastructure.platform.runtime_target import current_target, HostKind, PlatformKind, Architecture, ProcessRole\ndef same(x=None):\n    return x is HostKind.DESKTOP\n\n\ndef equal(x=None):\n    return x == HostKind.DESKTOP\n\n\ndef differs(x=None):\n    return x != HostKind.DESKTOP\n\n\ndef within(x=None):\n    return x in (HostKind.DESKTOP,)\n\n\n",
    },
    expect: [
      "py/py_20.py same desktop-vs-browser HostKind comparison",
      "py/py_20.py equal desktop-vs-browser HostKind comparison",
      "py/py_20.py differs desktop-vs-browser HostKind comparison",
      "py/py_20.py within desktop-vs-browser HostKind comparison",
    ],
  },
  {
    id: "PY-21",
    files: {
      "py/py_21.py":
        "from quiltor.infrastructure.platform.runtime_target import current_target, HostKind, PlatformKind, Architecture, ProcessRole\ndef same(x=None):\n    return x is PlatformKind.LINUX\n\n\ndef equal(x=None):\n    return x == PlatformKind.LINUX\n\n\ndef differs(x=None):\n    return x != PlatformKind.LINUX\n\n\ndef within(x=None):\n    return x in (PlatformKind.LINUX,)\n\n\n",
    },
    expect: [
      "py/py_21.py same os PlatformKind comparison",
      "py/py_21.py equal os PlatformKind comparison",
      "py/py_21.py differs os PlatformKind comparison",
      "py/py_21.py within os PlatformKind comparison",
    ],
  },
  {
    id: "PY-22",
    files: {
      "py/py_22.py":
        "from quiltor.infrastructure.platform.runtime_target import current_target, HostKind, PlatformKind, Architecture, ProcessRole\ndef same(x=None):\n    return x is Architecture.ARM64\n\n\ndef equal(x=None):\n    return x == Architecture.ARM64\n\n\ndef differs(x=None):\n    return x != Architecture.ARM64\n\n\ndef within(x=None):\n    return x in (Architecture.ARM64,)\n\n\n",
    },
    expect: [
      "py/py_22.py same cpu-arch Architecture comparison",
      "py/py_22.py equal cpu-arch Architecture comparison",
      "py/py_22.py differs cpu-arch Architecture comparison",
      "py/py_22.py within cpu-arch Architecture comparison",
    ],
  },
  {
    id: "PY-23",
    files: {
      "py/py_23.py":
        "from quiltor.infrastructure.platform.runtime_target import current_target, HostKind, PlatformKind, Architecture, ProcessRole\ndef f(x=None):\n    return {HostKind.WEB: 1}[x]\n",
    },
    expect: ["py/py_23.py f desktop-vs-browser HostKind table"],
  },
  {
    id: "PY-24",
    files: {
      "py/py_24.py":
        "from quiltor.infrastructure.platform.runtime_target import current_target, HostKind, PlatformKind, Architecture, ProcessRole\ndef f(x=None):\n    match x:\n        case Architecture.ARM64:\n            return 1\n",
    },
    expect: ["py/py_24.py f cpu-arch Architecture match"],
  },
  {
    id: "PY-25",
    files: {
      "py/py_25.py":
        'from quiltor.infrastructure.platform.runtime_target import current_target, HostKind, PlatformKind, Architecture, ProcessRole\ndef compared(x=None):\n    return current_target().process_role.value == x\n\n\ndef matched(x=None):\n    match current_target().process_role.value:\n        case "cli":\n            return 1\n\n\ndef asked(x=None):\n    return current_target().process_role is not None\n',
    },
    expect: [
      "py/py_25.py compared desktop-vs-browser ProcessRole comparison",
      "py/py_25.py matched desktop-vs-browser ProcessRole match",
    ],
  },
  {
    id: "PY-26",
    files: {
      "py/py_26.py":
        'def f(x=None):\n    return x.platform == "windows" or x.host != "web" or x.architecture in ("arm64",)\n',
    },
    expect: [
      "py/py_26.py f cpu-arch Architecture comparison",
      "py/py_26.py f desktop-vs-browser HostKind comparison",
      "py/py_26.py f os PlatformKind comparison",
    ],
  },
  {
    id: "PY-27",
    files: {
      "py/py_27.py":
        'def compared_platform(x=None):\n    return x.platform.value == x.other\n\n\ndef compared_host(x=None):\n    return x.host.value == x.other\n\n\ndef compared_architecture(x=None):\n    return x.architecture.value == x.other\n\n\ndef matched_platform(x=None):\n    match x.platform.value:\n        case "a":\n            return 1\n\n\ndef matched_host(x=None):\n    match x.host.value:\n        case "a":\n            return 1\n\n\ndef matched_architecture(x=None):\n    match x.architecture.value:\n        case "a":\n            return 1\n\n\n',
    },
    expect: [
      "py/py_27.py compared_platform os PlatformKind comparison",
      "py/py_27.py compared_host desktop-vs-browser HostKind comparison",
      "py/py_27.py compared_architecture cpu-arch Architecture comparison",
      "py/py_27.py matched_platform os PlatformKind match",
      "py/py_27.py matched_host desktop-vs-browser HostKind match",
      "py/py_27.py matched_architecture cpu-arch Architecture match",
    ],
  },
  {
    id: "PY-28",
    files: {
      "py/py_28.py":
        'def on_platform(x=None):\n    match x.platform:\n        case "windows":\n            return 1\n\n\ndef on_host(x=None):\n    match x.host:\n        case "desktop":\n            return 1\n\n\ndef on_architecture(x=None):\n    match x.architecture:\n        case "arm64":\n            return 1\n\n\n',
    },
    expect: [
      "py/py_28.py on_platform os PlatformKind match",
      "py/py_28.py on_host desktop-vs-browser HostKind match",
      "py/py_28.py on_architecture cpu-arch Architecture match",
    ],
  },
  {
    id: "PY-29",
    files: {
      "py/py_29.py":
        "from quiltor.infrastructure.platform.runtime_target import current_target, HostKind, PlatformKind, Architecture, ProcessRole\nNATIVE = (PlatformKind.WINDOWS, PlatformKind.MACOS)\ndef f(x=None):\n    return x.platform in NATIVE\n",
    },
    expect: ["py/py_29.py f os PlatformKind comparison"],
  },
  {
    id: "PY-30",
    files: {
      "py/py30.py":
        'LOCAL = ("windows", "macos")\ndef f(x=None):\n    return x.platform in LOCAL\n',
      "py/a/values.py": 'VALUES_A = ("windows", "macos")\n',
      "py/a/use.py":
        "from py.a.values import VALUES_A\n\n\ndef f(x=None):\n    return x.platform in VALUES_A\n",
      "py/b/values.py": 'VALUES_B = ("windows", "macos")\n',
      "py/b/use.py":
        "from py.b import values\n\n\ndef f(x=None):\n    return x.platform in values.VALUES_B\n",
      "py/c/values.py": 'VALUES_C = ("windows", "macos")\n',
      "py/c/use.py":
        "from . import values\n\n\ndef f(x=None):\n    return x.platform in values.VALUES_C\n",
    },
    expect: [
      "py/py30.py f os PlatformKind comparison",
      "py/a/use.py f os PlatformKind comparison",
      "py/b/use.py f os PlatformKind comparison",
      "py/c/use.py f os PlatformKind comparison",
    ],
  },
  {
    id: "PY-31",
    files: {
      "py/py_31.py":
        'import platform\nimport sys\nSAME = sys.platform == "win32"\nNOT = not sys.platform\nBOTH = sys.platform and 1\nEITHER = sys.platform or 1\nPICK = 1 if sys.platform else 2\nPART = platform.uname().system\nFORMAT = f"{sys.platform}-x"\nJOINED = sys.platform + "-x"\n\n\ndef use_same():\n    return SAME\n\n\ndef use_not():\n    return NOT\n\n\ndef use_both():\n    return BOTH\n\n\ndef use_either():\n    return EITHER\n\n\ndef use_pick():\n    return PICK\n\n\ndef use_part():\n    return PART\n\n\ndef use_format():\n    return FORMAT\n\n\ndef use_joined():\n    return JOINED\n',
    },
    expect: [
      "py/py_31.py SAME os sys.platform",
      "py/py_31.py NOT os sys.platform",
      "py/py_31.py BOTH os sys.platform",
      "py/py_31.py EITHER os sys.platform",
      "py/py_31.py PICK os sys.platform",
      "py/py_31.py PART os platform.uname()",
      "py/py_31.py FORMAT os sys.platform",
      "py/py_31.py JOINED os sys.platform",
      "py/py_31.py use_same os ref:SAME",
      "py/py_31.py use_not os ref:NOT",
      "py/py_31.py use_both os ref:BOTH",
      "py/py_31.py use_either os ref:EITHER",
      "py/py_31.py use_pick os ref:PICK",
      "py/py_31.py use_part os ref:PART",
      "py/py_31.py use_format os ref:FORMAT",
      "py/py_31.py use_joined os ref:JOINED",
    ],
  },
  {
    id: "PY-32",
    files: {
      "py/py_32.py":
        'from quiltor.infrastructure.platform import system\nimport sys\nCALL = system.os_name()\nLOWER = sys.platform.lower()\nUPPER = sys.platform.upper()\nFOLDED = sys.platform.casefold()\nSTARTS = sys.platform.startswith("w")\nENDS = sys.platform.endswith("2")\n\n\ndef use_call():\n    return CALL\n\n\ndef use_lower():\n    return LOWER\n\n\ndef use_upper():\n    return UPPER\n\n\ndef use_folded():\n    return FOLDED\n\n\ndef use_starts():\n    return STARTS\n\n\ndef use_ends():\n    return ENDS\n',
    },
    expect: [
      "py/py_32.py CALL os os_name()",
      "py/py_32.py LOWER os sys.platform",
      "py/py_32.py UPPER os sys.platform",
      "py/py_32.py FOLDED os sys.platform",
      "py/py_32.py STARTS os sys.platform",
      "py/py_32.py ENDS os sys.platform",
      "py/py_32.py use_call os ref:CALL",
      "py/py_32.py use_lower os ref:LOWER",
      "py/py_32.py use_upper os ref:UPPER",
      "py/py_32.py use_folded os ref:FOLDED",
      "py/py_32.py use_starts os ref:STARTS",
      "py/py_32.py use_ends os ref:ENDS",
    ],
  },
  {
    id: "PY-33",
    files: {
      "py/py_33/consts.py": 'import sys\nWIN = sys.platform == "win32"\n',
      "py/py_33/use.py": "from py.py_33.consts import WIN as w\n\n\ndef f():\n    return w\n",
      "py/py_33/plain.py": "from py.py_33.consts import WIN\n\n\ndef f():\n    return WIN\n",
    },
    expect: [
      "py/py_33/consts.py WIN os sys.platform",
      "py/py_33/use.py f os ref:WIN",
      "py/py_33/plain.py f os ref:WIN",
    ],
  },
  {
    id: "PY-34",
    files: {
      "py/py_34/consts.py": 'import sys\nWIN = sys.platform == "win32"\n',
      "py/py_34/use.py": "from .consts import WIN\ndef f(x=None):\n    return WIN\n",
    },
    expect: ["py/py_34/consts.py WIN os sys.platform", "py/py_34/use.py f os ref:WIN"],
  },
  {
    id: "PY-35",
    files: {
      "py/py_35/consts.py": 'import sys\nWIN = sys.platform == "win32"\n',
      "py/py_35/use.py": "from py.py_35 import consts\n\n\ndef f():\n    return consts.WIN\n",
      "py/py_35/near.py": "from . import consts\n\n\ndef f():\n    return consts.WIN\n",
    },
    expect: [
      "py/py_35/consts.py WIN os sys.platform",
      "py/py_35/use.py f os ref:WIN",
      "py/py_35/near.py f os ref:WIN",
    ],
  },
  {
    id: "PY-36",
    files: {
      "py/py_36/consts.py": 'import sys\nWIN = sys.platform == "win32"\n',
      "py/py_36/use.py":
        "import py.py_36.consts\nimport py.py_36.consts as c\ndef f(x=None):\n    return py.py_36.consts.WIN or c.WIN\n",
    },
    expect: [
      "py/py_36/consts.py WIN os sys.platform",
      "py/py_36/use.py f os ref:WIN",
      "py/py_36/use.py f os ref:WIN",
    ],
  },
  {
    id: "PY-37",
    files: {
      "py/py_37/consts.py": 'import sys\nWIN = sys.platform == "win32"\n',
      "py/py_37/use.py": "from py.py_37 import WIN\ndef f(x=None):\n    return WIN\n",
      "py/py_37/__init__.py": "from .consts import WIN\n",
    },
    expect: ["py/py_37/consts.py WIN os sys.platform", "py/py_37/use.py f os ref:WIN"],
  },
  {
    id: "PY-38",
    files: {
      "py/py_38/consts.py": 'import sys\nWIN = sys.platform == "win32"\n',
      "py/py_38/use.py": "from py.py_38.all import *\ndef f(x=None):\n    return WIN\n",
      "py/py_38/all.py": "from .consts import *\n",
    },
    expect: ["py/py_38/consts.py WIN os sys.platform", "py/py_38/use.py f os ref:WIN"],
  },
  {
    id: "RS-01",
    files: {
      "lines/rs-01.rs":
        '#[cfg(target_os = "linux")]\nfn g() {}\nfn f() {\n    if cfg!(target_os = "macos") {}\n}\n',
    },
    expect: ["lines/rs-01.rs g os cfg(target_os)", "lines/rs-01.rs f os cfg(target_os)"],
  },
  {
    id: "RS-02",
    files: {
      "lines/rs-02.rs":
        '#[cfg(all(\n    unix,\n    not(any(target_os = "ios", windows)),\n))]\nfn f() {}\n',
    },
    expect: [
      "lines/rs-02.rs f os cfg(target_os)",
      "lines/rs-02.rs f os cfg(windows|unix)",
      "lines/rs-02.rs f os cfg(windows|unix)",
    ],
  },
  {
    id: "RS-03",
    files: {
      "lines/rs-03.rs": '#[cfg_attr(target_os = "windows", allow(dead_code))]\nfn f() {}\n',
    },
    expect: ["lines/rs-03.rs f os cfg(target_os)"],
  },
  {
    id: "RS-04",
    files: {
      "lines/rs-04.rs": "#[cfg(windows)]\nfn f() {}\n#[cfg(unix)]\nfn g() {}\n",
    },
    expect: ["lines/rs-04.rs f os cfg(windows|unix)", "lines/rs-04.rs g os cfg(windows|unix)"],
  },
  {
    id: "RS-05",
    files: {
      "lines/rs-05.rs": '#[cfg(target_arch = "aarch64")]\nfn f() {}\n',
    },
    expect: ["lines/rs-05.rs f cpu-arch target_arch"],
  },
  {
    id: "RS-06",
    files: {
      "lines/rs-06.rs": '#[cfg(target_family = "unix")]\nfn f() {}\n',
    },
    expect: ["lines/rs-06.rs f os target_family"],
  },
  {
    id: "RS-07",
    files: {
      "lines/rs-07.rs":
        "fn f() {\n    let _ = (std::env::consts::OS, consts::ARCH, env::consts::FAMILY);\n    let _ = consts::OS;\n}\n",
    },
    expect: [
      "lines/rs-07.rs f cpu-arch env::consts::ARCH",
      "lines/rs-07.rs f os env::consts::FAMILY",
      "lines/rs-07.rs f os env::consts::OS",
      "lines/rs-07.rs f os env::consts::OS",
    ],
  },
  {
    id: "RS-08",
    files: {
      "lines/rs-08.rs":
        'fn above() {}\n#[cfg(unix)]\nmod below {}\n#[cfg(windows)]\n#[allow(dead_code)]\npub(crate) async fn far() {}\nfn holder() {\n    #[cfg(target_arch = "x86_64")]\n    let _x = 1;\n}\nfn after() {}\n',
    },
    expect: [
      "lines/rs-08.rs below os cfg(windows|unix)",
      "lines/rs-08.rs far os cfg(windows|unix)",
      "lines/rs-08.rs holder cpu-arch target_arch",
    ],
  },
  {
    id: "SH-01",
    files: {
      "lines/sh-01.bash": 'case "$(uname -s)" in\nesac\n',
      "lines/sh-01.sh": "uname -m\n",
    },
    expect: ["lines/sh-01.bash <module> os uname", "lines/sh-01.sh <module> os uname"],
  },
  {
    id: "SH-02",
    files: {
      "lines/sh-02.sh": 'case "$OSTYPE" in\nesac\ncase "${OSTYPE}" in\nesac\n',
    },
    expect: ["lines/sh-02.sh <module> os $OSTYPE", "lines/sh-02.sh <module> os $OSTYPE"],
  },
  {
    id: "PS-01",
    files: {
      "lines/ps-01.ps1": 'if ($IsWindows) { "a" }\nif ($IsMacOS) { "b" }\nif ($IsLinux) { "c" }\n',
    },
    expect: [
      "lines/ps-01.ps1 <module> os $IsWindows|$IsMacOS|$IsLinux",
      "lines/ps-01.ps1 <module> os $IsWindows|$IsMacOS|$IsLinux",
      "lines/ps-01.ps1 <module> os $IsWindows|$IsMacOS|$IsLinux",
    ],
  },
  {
    id: "PS-02",
    files: {
      "lines/ps-02.ps1": 'if ($env:OS -eq "Windows_NT") { "a" }\n',
    },
    expect: ["lines/ps-02.ps1 <module> os $env:OS"],
  },
  {
    id: "CMD-01",
    files: {
      "lines/cmd-01.bat": 'if "%OS%"=="Windows_NT" echo a\n',
      "lines/cmd-01.cmd": "echo %OS%\n",
    },
    expect: ["lines/cmd-01.bat <module> os %OS%", "lines/cmd-01.cmd <module> os %OS%"],
  },
  {
    id: "CMD-02",
    files: {
      "lines/cmd-02.cmd":
        'if "%PROCESSOR_ARCHITECTURE%"=="AMD64" echo a\necho %PROCESSOR_ARCHITEW6432%\n',
    },
    expect: [
      "lines/cmd-02.cmd <module> cpu-arch %PROCESSOR_ARCHITECTURE%",
      "lines/cmd-02.cmd <module> cpu-arch %PROCESSOR_ARCHITECTURE%",
    ],
  },
];

// Spellings that stand near a seen one and are not a branch.
const QUIET = {
  "quiet/tables.mjs":
    "const TABLE = { win32: 1 }[process.platform];\nconst RAN = run(process.platform);\nexport const read = () => [TABLE, RAN];\n",
  "quiet/tables.py":
    "import sys\nfrom quiltor.infrastructure.platform import system\nTABLE = TABLES.get(system.os_name())\nRAN = run(sys.platform)\n\n\ndef read():\n    return TABLE, RAN\n",
  "quiet/fields.py":
    'def read(url, args):\n    return url.host == "example.org" or args.platform == args.other or url.host is None\n',
  "quiet/lib.rs":
    '// cfg(windows)\n/* cfg(unix) /* nested */ consts::OS */\nfn help() -> &\'static str {\n    "set cfg(target_os) in build.rs"\n}\n#[cfg(feature = "unix")]\nfn other() {}\n',
  "quiet/a.ps1": "<#\nif ($IsWindows) {}\n#>\n# $env:OS\n",
  "quiet/a.cmd": "rem %OS%\n:: %OS%\n",
  "quiet/a.sh": "# uname $OSTYPE\n",
  "quiet/other.mjs":
    "const SHELL = pick(process.platform).toLowerCase();\nconst STATUS = run(process.platform).status;\nexport const read = () => [SHELL, STATUS];\n",
  "quiet/other.py":
    'import sys\nfrom quiltor.infrastructure.platform.runtime_target import PlatformKind\n\nSHELL = pick(sys.platform).lower()\nSTATUS = run(sys.platform).returncode\nSHELLS = {PlatformKind.WINDOWS: "cmd", PlatformKind.LINUX: "sh"}\n\n\ndef read(kind):\n    return SHELL, STATUS, SHELLS[kind]\n',
};
const QUIET_EXPECT = [
  "quiet/other.mjs SHELL os process.platform",
  "quiet/other.mjs STATUS os process.platform",
  "quiet/other.py SHELL os sys.platform",
  "quiet/other.py STATUS os sys.platform",
  "quiet/other.py SHELLS os PlatformKind table",
  "quiet/tables.mjs TABLE os process.platform",
  "quiet/tables.mjs RAN os process.platform",
  "quiet/tables.py TABLE os os_name()",
  "quiet/tables.py RAN os sys.platform",
];

// The symbol of a finding, derived by lib/ts_symbols.mjs.
const SYMBOLS = {
  "symbols/a.mjs": "export class A {\n  constructor() {\n    this.os = process.platform;\n  }\n}\n",
};

let root;
let findings;

test.before(async () => {
  root = mkdtempSync(join(tmpdir(), "quiltor-closed-list-"));
  const files = Object.assign({}, QUIET, SYMBOLS, ...CASES.map((item) => item.files));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const scope = { extensions: Object.keys(SCANNER_BY_EXTENSION), exempt: [] };
  ({ findings } = await scanPlatformBranches(root, { scope, kindOverrides: [] }));
});
test.after(() => rmSync(root, { recursive: true, force: true }));

const of = (files) =>
  findings
    .filter((finding) => files.includes(finding.file))
    .map(({ file, symbol, kind, pattern }) => `${file} ${symbol} ${kind} ${pattern}`)
    .sort();

for (const { id, files, expect } of CASES) {
  test(`seen: ${id}`, () => {
    assert.deepEqual(of(Object.keys(files)), [...expect].sort());
  });
}

test("a branch in a constructor is keyed by class and constructor", () => {
  assert.deepEqual(of(Object.keys(SYMBOLS)), ["symbols/a.mjs A.constructor os process.platform"]);
});

// What a row says in backticks is a spelling: it must stand in that row's fixture, as its own
// token and on a line that takes part in an expected finding (lib/fixture_spellings.mjs), so a
// row cannot grow past what is tested. A file path counts too. Plain words ("renamed",
// "a choice") are not held by this.
test("every spelling a row names stands in its fixture", () => {
  const doc = readFileSync(
    new URL("../../docs/quality/platform-branches.md", import.meta.url),
    "utf8",
  );
  const rows = [...doc.matchAll(/^\| ((?:JS|PY|RS|SH|PS|CMD)-\d\d) +\| (.*?) *\|$/gm)];
  const missing = rows.flatMap(([, id, text]) => {
    const item = CASES.find((entry) => entry.id === id);
    const fixture = Object.entries(item.files).flatMap(([path, source]) => {
      const lines = findings.filter((found) => found.file === path).map((found) => found.line);
      const used = findingText(path, source, lines);
      return used.length ? [path, ...used] : [];
    });
    return [...text.matchAll(/`([^`]+)`/g)]
      .map((span) => span[1].replaceAll("\\|", "|"))
      .filter((span) => !fixture.some((line) => holdsSpelling(line, span)))
      .map((span) => `${id}: ${span}`);
  });
  assert.equal(rows.length, CASES.length);
  assert.deepEqual(missing, []);
});

test("a spelling counts only as its own token", () => {
  assert.equal(holdsSpelling('marginTop: "1rem"', "em"), false);
  assert.equal(holdsSpelling('paddingLeft: "1em"', "em"), true);
  assert.equal(holdsSpelling('import os from "node:os";', '"os"'), false);
  assert.equal(holdsSpelling('require("node:os");', "os"), false);
  assert.equal(holdsSpelling('import os from "os";', "os"), true);
  assert.equal(holdsSpelling("let _ = consts::OS;", "OS"), true);
  assert.equal(holdsSpelling("return $WIN;", "$"), true);
});

test("a line without a finding does not hold a spelling", () => {
  assert.deepEqual(findingText("a.ps1", "if ($IsWindows) {}\nif ($IsCoreCLR) {}\n", [1]), [
    "if ($IsWindows) {}",
  ]);
});

test("tables, comments, strings and foreign fields are not branches", () => {
  assert.deepEqual(of(Object.keys(QUIET)), [...QUIET_EXPECT].sort());
});

test("every entry of the documented list has a fixture, and every fixture an entry", () => {
  const doc = readFileSync(
    new URL("../../docs/quality/platform-branches.md", import.meta.url),
    "utf8",
  );
  const listed = [...doc.matchAll(/^\| ((?:JS|PY|RS|SH|PS|CMD)-\d\d) +\|/gm)].map((m) => m[1]);
  assert.deepEqual(listed.sort(), CASES.map((item) => item.id).sort());
});

test("the enum values the Python scanner knows are those of runtime_target.py", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const declared = read("../../src/quiltor/infrastructure/platform/runtime_target.py");
  const scanner = read("./platform_branches_py.py");
  for (const name of ["PlatformKind", "HostKind", "Architecture"]) {
    const body = new RegExp(`class ${name}\\(str, Enum\\):\\n((?: {4}.*\\n)+)`).exec(declared)[1];
    const known = new RegExp(`"${name}": \\{([^}]*)\\}`).exec(scanner)[1];
    const values = (text) => [...text.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
    assert.deepEqual(values(known), values(body), name);
  }
});

test("the committed register lists exactly the extensions the scanner reads", () => {
  const register = JSON.parse(
    readFileSync(new URL("../../contracts/platform-branches.json", import.meta.url), "utf8"),
  );
  assert.deepEqual([...register.scope.extensions].sort(), Object.keys(SCANNER_BY_EXTENSION).sort());
});
