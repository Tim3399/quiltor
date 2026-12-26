// T-281-F2: the closed list of docs/quality/platform-branches.md, one fixture per entry. A test
// named after its ID is red without the scanner rule behind it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { SCANNER_BY_EXTENSION, scanPlatformBranches } from "./platform_branches.mjs";

const CASES = [
  {
    "id": "JS-01",
    "files": {
      "js/js-01.mjs": "export function f() {\n  return process.platform;\n}\n"
    },
    "expect": [
      "js/js-01.mjs f os process.platform"
    ]
  },
  {
    "id": "JS-02",
    "files": {
      "js/js-02.mjs": "export function f() {\n  return process.arch;\n}\n"
    },
    "expect": [
      "js/js-02.mjs f cpu-arch process.arch"
    ]
  },
  {
    "id": "JS-03",
    "files": {
      "js/js-03.mjs": "export function f() {\n  return navigator.platform;\n}\n"
    },
    "expect": [
      "js/js-03.mjs f os navigator.platform"
    ]
  },
  {
    "id": "JS-04",
    "files": {
      "js/js-04.mjs": "export function f() {\n  return navigator.userAgent;\n}\n"
    },
    "expect": [
      "js/js-04.mjs f os navigator.userAgent"
    ]
  },
  {
    "id": "JS-05",
    "files": {
      "js/js-05.mjs": "export function f() {\n  return navigator.userAgentData;\n}\n"
    },
    "expect": [
      "js/js-05.mjs f os navigator.userAgentData"
    ]
  },
  {
    "id": "JS-06",
    "files": {
      "js/js-06.ts": "export function f() {\n  return (navigator as { userAgentData?: string }).userAgentData ?? (navigator!).platform;\n}\n"
    },
    "expect": [
      "js/js-06.ts f os navigator.platform",
      "js/js-06.ts f os navigator.userAgentData"
    ]
  },
  {
    "id": "JS-07",
    "files": {
      "js/js-07.mjs": "export function f() {\n  return globalThis.navigator?.userAgent;\n}\n"
    },
    "expect": [
      "js/js-07.mjs f os navigator.userAgent"
    ]
  },
  {
    "id": "JS-08",
    "files": {
      "js/js-08.mjs": "export function f() {\n  const { env: { HOME }, platform } = process;\n  return [HOME, platform];\n}\n"
    },
    "expect": [
      "js/js-08.mjs f os process.platform"
    ]
  },
  {
    "id": "JS-09",
    "files": {
      "js/js-09.mjs": "export function f() {\n  const { userAgentData } = navigator;\n  return userAgentData;\n}\n"
    },
    "expect": [
      "js/js-09.mjs f os navigator.userAgentData"
    ]
  },
  {
    "id": "JS-10",
    "files": {
      "js/js-10.mjs": "import { platform } from \"node:process\";\nexport function f() {\n  return platform;\n}\n"
    },
    "expect": [
      "js/js-10.mjs f os process.platform"
    ]
  },
  {
    "id": "JS-11",
    "files": {
      "js/js-11.mjs": "import * as proc from \"node:process\";\nexport function f() {\n  return proc.arch;\n}\n"
    },
    "expect": [
      "js/js-11.mjs f cpu-arch process.arch"
    ]
  },
  {
    "id": "JS-12",
    "files": {
      "js/js-12.mjs": "import os from \"node:os\";\nexport function f() {\n  return os.platform();\n}\n"
    },
    "expect": [
      "js/js-12.mjs f os os.platform()"
    ]
  },
  {
    "id": "JS-13",
    "files": {
      "js/js-13.mjs": "import os from \"node:os\";\nexport function f() {\n  return os.type();\n}\n"
    },
    "expect": [
      "js/js-13.mjs f os os.type()"
    ]
  },
  {
    "id": "JS-14",
    "files": {
      "js/js-14.mjs": "import os from \"node:os\";\nexport function f() {\n  return os.arch();\n}\n"
    },
    "expect": [
      "js/js-14.mjs f cpu-arch os.arch()"
    ]
  },
  {
    "id": "JS-15",
    "files": {
      "js/js-15.mjs": "import os from \"node:os\";\nexport function f() {\n  return os.machine();\n}\n"
    },
    "expect": [
      "js/js-15.mjs f cpu-arch os.machine()"
    ]
  },
  {
    "id": "JS-16",
    "files": {
      "js/js-16.cjs": "const { arch } = require(\"os\");\nexport function f() {\n  return arch();\n}\n"
    },
    "expect": [
      "js/js-16.cjs f cpu-arch os.arch()"
    ]
  },
  {
    "id": "JS-17",
    "files": {
      "js/js-17.ts": "export function f() {\n  return globalThis.window.pywebview?.api;\n}\n"
    },
    "expect": [
      "js/js-17.ts f desktop-vs-browser pywebview"
    ]
  },
  {
    "id": "JS-18",
    "files": {
      "js/js-18.mjs": "const HELD = process.platform === \"win32\";\nexport function f() {\n  return HELD;\n}\n"
    },
    "expect": [
      "js/js-18.mjs HELD os process.platform",
      "js/js-18.mjs f os ref:HELD"
    ]
  },
  {
    "id": "JS-19",
    "files": {
      "js/js-19.mjs": "import os from \"node:os\";\nconst HELD = os.platform();\nexport function f() {\n  return HELD;\n}\n"
    },
    "expect": [
      "js/js-19.mjs HELD os os.platform()",
      "js/js-19.mjs f os ref:HELD"
    ]
  },
  {
    "id": "JS-20",
    "files": {
      "js/js-20.mjs": "const HELD = `${process.platform}-x`;\nexport function f() {\n  return HELD;\n}\n"
    },
    "expect": [
      "js/js-20.mjs HELD os process.platform",
      "js/js-20.mjs f os ref:HELD"
    ]
  },
  {
    "id": "JS-21",
    "files": {
      "js/js-21.mjs": "const HELD = process.platform.toLowerCase();\nexport function f() {\n  return HELD;\n}\n"
    },
    "expect": [
      "js/js-21.mjs HELD os process.platform",
      "js/js-21.mjs f os ref:HELD"
    ]
  },
  {
    "id": "JS-22",
    "files": {
      "js/js-22/def.mjs": "export const IS_X = process.platform === \"win32\";\n",
      "js/js-22/use.mjs": "import { IS_X as win } from \"./def\";\nexport function f() {\n  return win;\n}\n"
    },
    "expect": [
      "js/js-22/def.mjs IS_X os process.platform",
      "js/js-22/use.mjs f os ref:IS_X"
    ]
  },
  {
    "id": "JS-23",
    "files": {
      "js/js-23/def.mjs": "export const IS_X = process.platform === \"win32\";\n",
      "js/js-23/use.mjs": "import * as shared from \"./def\";\nexport function f() {\n  return shared.IS_X;\n}\n"
    },
    "expect": [
      "js/js-23/def.mjs IS_X os process.platform",
      "js/js-23/use.mjs f os ref:IS_X"
    ]
  },
  {
    "id": "JS-24",
    "files": {
      "js/js-24/def.mjs": "export const IS_X = process.platform === \"win32\";\n",
      "js/js-24/use.mjs": "import { IS_X } from \"./barrel\";\nexport function f() {\n  return IS_X;\n}\n",
      "js/js-24/barrel.mjs": "export * from \"./def\";\n"
    },
    "expect": [
      "js/js-24/def.mjs IS_X os process.platform",
      "js/js-24/use.mjs f os ref:IS_X"
    ]
  },
  {
    "id": "JS-25",
    "files": {
      "js/js-25/def.mjs": "export const IS_X = process.platform === \"win32\";\n",
      "js/js-25/use.mjs": "import { OTHER } from \"./outer\";\nexport function f() {\n  return OTHER;\n}\n",
      "js/js-25/inner.mjs": "export { IS_X as MID } from \"./def\";\n",
      "js/js-25/outer.mjs": "export { MID as OTHER } from \"./inner\";\n"
    },
    "expect": [
      "js/js-25/def.mjs IS_X os process.platform",
      "js/js-25/use.mjs f os ref:OTHER"
    ]
  },
  {
    "id": "JS-26",
    "files": {
      "js/js-26/def.mjs": "export const IS_X = process.platform === \"win32\";\n",
      "js/js-26/use.mjs": "import { IS_X } from \"./again\";\nexport function f() {\n  return IS_X;\n}\n",
      "js/js-26/again.mjs": "import { IS_X } from \"./def\";\nexport { IS_X };\n"
    },
    "expect": [
      "js/js-26/def.mjs IS_X os process.platform",
      "js/js-26/use.mjs f os ref:IS_X"
    ]
  },
  {
    "id": "JS-27",
    "files": {
      "js/js-27/def.mjs": "export const IS_X = process.platform === \"win32\";\n",
      "js/js-27/use.mjs": "import { $WIN } from \"./dollar\";\nexport function f() {\n  return $WIN;\n}\n",
      "js/js-27/dollar.mjs": "export const $WIN = process.platform === \"win32\";\n"
    },
    "expect": [
      "js/js-27/def.mjs IS_X os process.platform",
      "js/js-27/use.mjs f os ref:$WIN",
      "js/js-27/dollar.mjs $WIN os process.platform"
    ]
  },
  {
    "id": "JS-28",
    "files": {
      "ext/a.ts": "export const a = () => process.arch;\n",
      "ext/a.tsx": "export const a = () => process.arch;\n",
      "ext/a.mts": "export const a = () => process.arch;\n",
      "ext/a.cts": "export const a = () => process.arch;\n",
      "ext/a.js": "export const a = () => process.arch;\n",
      "ext/a.jsx": "export const a = () => process.arch;\n",
      "ext/a.mjs": "export const a = () => process.arch;\n",
      "ext/a.cjs": "export const a = () => process.arch;\n"
    },
    "expect": [
      "ext/a.ts a cpu-arch process.arch",
      "ext/a.tsx a cpu-arch process.arch",
      "ext/a.mts a cpu-arch process.arch",
      "ext/a.cts a cpu-arch process.arch",
      "ext/a.js a cpu-arch process.arch",
      "ext/a.jsx a cpu-arch process.arch",
      "ext/a.mjs a cpu-arch process.arch",
      "ext/a.cjs a cpu-arch process.arch"
    ]
  },
  {
    "id": "PY-01",
    "files": {
      "py/py_01.py": "import sys\ndef f(x=None):\n    return sys.platform\n"
    },
    "expect": [
      "py/py_01.py f os sys.platform"
    ]
  },
  {
    "id": "PY-02",
    "files": {
      "py/py_02.py": "import os\ndef f(x=None):\n    return os.name\n"
    },
    "expect": [
      "py/py_02.py f os os.name"
    ]
  },
  {
    "id": "PY-03",
    "files": {
      "py/py_03.py": "from sys import platform\nfrom os import name as n\ndef f(x=None):\n    return platform, n\n"
    },
    "expect": [
      "py/py_03.py f os os.name",
      "py/py_03.py f os sys.platform"
    ]
  },
  {
    "id": "PY-04",
    "files": {
      "py/py_04.py": "import platform\ndef f(x=None):\n    return platform.system()\n"
    },
    "expect": [
      "py/py_04.py f os platform.system()"
    ]
  },
  {
    "id": "PY-05",
    "files": {
      "py/py_05.py": "import platform\ndef f(x=None):\n    return platform.mac_ver()\n"
    },
    "expect": [
      "py/py_05.py f os platform.mac_ver()"
    ]
  },
  {
    "id": "PY-06",
    "files": {
      "py/py_06.py": "import platform\ndef f(x=None):\n    return platform.win32_ver()\n"
    },
    "expect": [
      "py/py_06.py f os platform.win32_ver()"
    ]
  },
  {
    "id": "PY-07",
    "files": {
      "py/py_07.py": "import platform\ndef f(x=None):\n    return platform.uname()\n"
    },
    "expect": [
      "py/py_07.py f os platform.uname()"
    ]
  },
  {
    "id": "PY-08",
    "files": {
      "py/py_08.py": "import os\ndef f(x=None):\n    return os.uname()\n"
    },
    "expect": [
      "py/py_08.py f os os.uname()"
    ]
  },
  {
    "id": "PY-09",
    "files": {
      "py/py_09.py": "import platform\ndef f(x=None):\n    return platform.machine()\n"
    },
    "expect": [
      "py/py_09.py f cpu-arch platform.machine()"
    ]
  },
  {
    "id": "PY-10",
    "files": {
      "py/py_10.py": "from platform import system\ndef f(x=None):\n    return system()\n"
    },
    "expect": [
      "py/py_10.py f os platform.system()"
    ]
  },
  {
    "id": "PY-11",
    "files": {
      "py/py_11.py": "import webview\ndef f(x=None):\n    return webview.guilib.renderer\n"
    },
    "expect": [
      "py/py_11.py f webview-engine webview.guilib"
    ]
  },
  {
    "id": "PY-12",
    "files": {
      "py/py_12.py": "import webview\ndef f(x=None):\n    return webview.platform\n"
    },
    "expect": [
      "py/py_12.py f webview-engine webview.platform"
    ]
  },
  {
    "id": "PY-13",
    "files": {
      "py/py_13.py": "def f(x=None):\n    return IS_MAC\n"
    },
    "expect": [
      "py/py_13.py f os IS_MAC"
    ]
  },
  {
    "id": "PY-14",
    "files": {
      "py/py_14.py": "def f(x=None):\n    return IS_WINDOWS\n"
    },
    "expect": [
      "py/py_14.py f os IS_WINDOWS"
    ]
  },
  {
    "id": "PY-15",
    "files": {
      "py/py_15.py": "def f(x=None):\n    return IS_LINUX\n"
    },
    "expect": [
      "py/py_15.py f os IS_LINUX"
    ]
  },
  {
    "id": "PY-16",
    "files": {
      "py/py_16.py": "from quiltor.infrastructure.platform import system\ndef f(x=None):\n    return system.os_name()\n"
    },
    "expect": [
      "py/py_16.py f os os_name()"
    ]
  },
  {
    "id": "PY-17",
    "files": {
      "py/py_17.py": "from quiltor.infrastructure.platform import system\ndef f(x=None):\n    return system.machine_arch()\n"
    },
    "expect": [
      "py/py_17.py f cpu-arch machine_arch()"
    ]
  },
  {
    "id": "PY-18",
    "files": {
      "py/py_18.py": "from quiltor.infrastructure.platform import system\ndef f(x=None):\n    return system.is_apple_silicon()\n"
    },
    "expect": [
      "py/py_18.py f cpu-arch is_apple_silicon()"
    ]
  },
  {
    "id": "PY-19",
    "files": {
      "py/py_19.py": "from quiltor.infrastructure.platform.runtime_target import current_target, HostKind, PlatformKind, Architecture, ProcessRole\ndef f(x=None):\n    return x is ProcessRole.DESKTOP\n"
    },
    "expect": [
      "py/py_19.py f desktop-vs-browser ProcessRole comparison"
    ]
  },
  {
    "id": "PY-20",
    "files": {
      "py/py_20.py": "from quiltor.infrastructure.platform.runtime_target import current_target, HostKind, PlatformKind, Architecture, ProcessRole\ndef f(x=None):\n    return x is HostKind.DESKTOP\n"
    },
    "expect": [
      "py/py_20.py f desktop-vs-browser HostKind comparison"
    ]
  },
  {
    "id": "PY-21",
    "files": {
      "py/py_21.py": "from quiltor.infrastructure.platform.runtime_target import current_target, HostKind, PlatformKind, Architecture, ProcessRole\ndef f(x=None):\n    return x is PlatformKind.LINUX\n"
    },
    "expect": [
      "py/py_21.py f os PlatformKind comparison"
    ]
  },
  {
    "id": "PY-22",
    "files": {
      "py/py_22.py": "from quiltor.infrastructure.platform.runtime_target import current_target, HostKind, PlatformKind, Architecture, ProcessRole\ndef f(x=None):\n    return x is Architecture.ARM64\n"
    },
    "expect": [
      "py/py_22.py f cpu-arch Architecture comparison"
    ]
  },
  {
    "id": "PY-23",
    "files": {
      "py/py_23.py": "from quiltor.infrastructure.platform.runtime_target import current_target, HostKind, PlatformKind, Architecture, ProcessRole\ndef f(x=None):\n    return {HostKind.WEB: 1}[x]\n"
    },
    "expect": [
      "py/py_23.py f desktop-vs-browser HostKind table"
    ]
  },
  {
    "id": "PY-24",
    "files": {
      "py/py_24.py": "from quiltor.infrastructure.platform.runtime_target import current_target, HostKind, PlatformKind, Architecture, ProcessRole\ndef f(x=None):\n    match x:\n        case Architecture.ARM64:\n            return 1\n"
    },
    "expect": [
      "py/py_24.py f cpu-arch Architecture match"
    ]
  },
  {
    "id": "PY-25",
    "files": {
      "py/py_25.py": "from quiltor.infrastructure.platform.runtime_target import current_target, HostKind, PlatformKind, Architecture, ProcessRole\ndef f(x=None):\n    return current_target().process_role.value == x\n"
    },
    "expect": [
      "py/py_25.py f desktop-vs-browser ProcessRole comparison"
    ]
  },
  {
    "id": "PY-26",
    "files": {
      "py/py_26.py": "def f(x=None):\n    return x.platform == \"windows\" or x.host != \"web\" or x.architecture in (\"arm64\",)\n"
    },
    "expect": [
      "py/py_26.py f cpu-arch Architecture comparison",
      "py/py_26.py f desktop-vs-browser HostKind comparison",
      "py/py_26.py f os PlatformKind comparison"
    ]
  },
  {
    "id": "PY-27",
    "files": {
      "py/py_27.py": "def f(x=None):\n    return x.platform.value == x.other\n"
    },
    "expect": [
      "py/py_27.py f os PlatformKind comparison"
    ]
  },
  {
    "id": "PY-28",
    "files": {
      "py/py_28.py": "def f(x=None):\n    match x.host:\n        case \"desktop\":\n            return 1\n"
    },
    "expect": [
      "py/py_28.py f desktop-vs-browser HostKind match"
    ]
  },
  {
    "id": "PY-29",
    "files": {
      "py/py_29.py": "from quiltor.infrastructure.platform.runtime_target import current_target, HostKind, PlatformKind, Architecture, ProcessRole\nNATIVE = (PlatformKind.WINDOWS, PlatformKind.MACOS)\ndef f(x=None):\n    return x.platform in NATIVE\n"
    },
    "expect": [
      "py/py_29.py f os PlatformKind comparison"
    ]
  },
  {
    "id": "PY-30",
    "files": {
      "py/py_30.py": "from py.values import DESKTOPS\ndef f(x=None):\n    return x.platform in DESKTOPS\n",
      "py/values.py": "DESKTOPS = (\"windows\", \"macos\")\n"
    },
    "expect": [
      "py/py_30.py f os PlatformKind comparison"
    ]
  },
  {
    "id": "PY-31",
    "files": {
      "py/py_31.py": "import sys\nHELD = sys.platform == \"win32\"\ndef f(x=None):\n    return HELD\n"
    },
    "expect": [
      "py/py_31.py HELD os sys.platform",
      "py/py_31.py f os ref:HELD"
    ]
  },
  {
    "id": "PY-32",
    "files": {
      "py/py_32.py": "from quiltor.infrastructure.platform import system\nHELD = system.os_name().upper()\ndef f(x=None):\n    return HELD\n"
    },
    "expect": [
      "py/py_32.py HELD os os_name()",
      "py/py_32.py f os ref:HELD"
    ]
  },
  {
    "id": "PY-33",
    "files": {
      "py/py_33/consts.py": "import sys\nWIN = sys.platform == \"win32\"\n",
      "py/py_33/use.py": "from py.py_33.consts import WIN as w\ndef f(x=None):\n    return w\n"
    },
    "expect": [
      "py/py_33/consts.py WIN os sys.platform",
      "py/py_33/use.py f os ref:WIN"
    ]
  },
  {
    "id": "PY-34",
    "files": {
      "py/py_34/consts.py": "import sys\nWIN = sys.platform == \"win32\"\n",
      "py/py_34/use.py": "from .consts import WIN\ndef f(x=None):\n    return WIN\n"
    },
    "expect": [
      "py/py_34/consts.py WIN os sys.platform",
      "py/py_34/use.py f os ref:WIN"
    ]
  },
  {
    "id": "PY-35",
    "files": {
      "py/py_35/consts.py": "import sys\nWIN = sys.platform == \"win32\"\n",
      "py/py_35/use.py": "from py.py_35 import consts\ndef f(x=None):\n    return consts.WIN\n"
    },
    "expect": [
      "py/py_35/consts.py WIN os sys.platform",
      "py/py_35/use.py f os ref:WIN"
    ]
  },
  {
    "id": "PY-36",
    "files": {
      "py/py_36/consts.py": "import sys\nWIN = sys.platform == \"win32\"\n",
      "py/py_36/use.py": "import py.py_36.consts\nimport py.py_36.consts as c\ndef f(x=None):\n    return py.py_36.consts.WIN or c.WIN\n"
    },
    "expect": [
      "py/py_36/consts.py WIN os sys.platform",
      "py/py_36/use.py f os ref:WIN",
      "py/py_36/use.py f os ref:WIN"
    ]
  },
  {
    "id": "PY-37",
    "files": {
      "py/py_37/consts.py": "import sys\nWIN = sys.platform == \"win32\"\n",
      "py/py_37/use.py": "from py.py_37 import WIN\ndef f(x=None):\n    return WIN\n",
      "py/py_37/__init__.py": "from .consts import WIN\n"
    },
    "expect": [
      "py/py_37/consts.py WIN os sys.platform",
      "py/py_37/use.py f os ref:WIN"
    ]
  },
  {
    "id": "PY-38",
    "files": {
      "py/py_38/consts.py": "import sys\nWIN = sys.platform == \"win32\"\n",
      "py/py_38/use.py": "from py.py_38.all import *\ndef f(x=None):\n    return WIN\n",
      "py/py_38/all.py": "from .consts import *\n"
    },
    "expect": [
      "py/py_38/consts.py WIN os sys.platform",
      "py/py_38/use.py f os ref:WIN"
    ]
  },
  {
    "id": "RS-01",
    "files": {
      "lines/rs-01.rs": "fn f() {\n    if cfg!(target_os = \"macos\") {}\n}\n"
    },
    "expect": [
      "lines/rs-01.rs f os cfg(target_os)"
    ]
  },
  {
    "id": "RS-02",
    "files": {
      "lines/rs-02.rs": "#[cfg(all(\n    unix,\n    not(any(target_os = \"ios\", windows)),\n))]\nfn f() {}\n"
    },
    "expect": [
      "lines/rs-02.rs f os cfg(target_os)",
      "lines/rs-02.rs f os cfg(windows|unix)",
      "lines/rs-02.rs f os cfg(windows|unix)"
    ]
  },
  {
    "id": "RS-03",
    "files": {
      "lines/rs-03.rs": "#[cfg_attr(target_os = \"windows\", allow(dead_code))]\nfn f() {}\n"
    },
    "expect": [
      "lines/rs-03.rs f os cfg(target_os)"
    ]
  },
  {
    "id": "RS-04",
    "files": {
      "lines/rs-04.rs": "#[cfg(windows)]\nfn f() {}\n"
    },
    "expect": [
      "lines/rs-04.rs f os cfg(windows|unix)"
    ]
  },
  {
    "id": "RS-05",
    "files": {
      "lines/rs-05.rs": "#[cfg(target_arch = \"aarch64\")]\nfn f() {}\n"
    },
    "expect": [
      "lines/rs-05.rs f cpu-arch target_arch"
    ]
  },
  {
    "id": "RS-06",
    "files": {
      "lines/rs-06.rs": "#[cfg(target_family = \"unix\")]\nfn f() {}\n"
    },
    "expect": [
      "lines/rs-06.rs f os target_family"
    ]
  },
  {
    "id": "RS-07",
    "files": {
      "lines/rs-07.rs": "fn f() {\n    let _ = (std::env::consts::OS, consts::ARCH, env::consts::FAMILY);\n}\n"
    },
    "expect": [
      "lines/rs-07.rs f cpu-arch env::consts::ARCH",
      "lines/rs-07.rs f os env::consts::FAMILY",
      "lines/rs-07.rs f os env::consts::OS"
    ]
  },
  {
    "id": "RS-08",
    "files": {
      "lines/rs-08.rs": "fn above() {}\n#[cfg(unix)]\nmod below {}\n"
    },
    "expect": [
      "lines/rs-08.rs below os cfg(windows|unix)"
    ]
  },
  {
    "id": "SH-01",
    "files": {
      "lines/sh-01.bash": "case \"$(uname -s)\" in\nesac\n"
    },
    "expect": [
      "lines/sh-01.bash <module> os uname"
    ]
  },
  {
    "id": "SH-02",
    "files": {
      "lines/sh-02.sh": "case \"$OSTYPE\" in\nesac\ncase \"${OSTYPE}\" in\nesac\n"
    },
    "expect": [
      "lines/sh-02.sh <module> os $OSTYPE",
      "lines/sh-02.sh <module> os $OSTYPE"
    ]
  },
  {
    "id": "PS-01",
    "files": {
      "lines/ps-01.ps1": "if ($IsWindows) { \"a\" }\n"
    },
    "expect": [
      "lines/ps-01.ps1 <module> os $IsWindows|$IsMacOS|$IsLinux"
    ]
  },
  {
    "id": "PS-02",
    "files": {
      "lines/ps-02.ps1": "if ($env:OS -eq \"Windows_NT\") { \"a\" }\n"
    },
    "expect": [
      "lines/ps-02.ps1 <module> os $env:OS"
    ]
  },
  {
    "id": "CMD-01",
    "files": {
      "lines/cmd-01.bat": "if \"%OS%\"==\"Windows_NT\" echo a\n"
    },
    "expect": [
      "lines/cmd-01.bat <module> os %OS%"
    ]
  },
  {
    "id": "CMD-02",
    "files": {
      "lines/cmd-02.cmd": "if \"%PROCESSOR_ARCHITECTURE%\"==\"AMD64\" echo a\n"
    },
    "expect": [
      "lines/cmd-02.cmd <module> cpu-arch %PROCESSOR_ARCHITECTURE%"
    ]
  }
];

// Spellings that stand near a seen one and are not a branch.
const QUIET = {
  "quiet/tables.mjs": "const TABLE = { win32: 1 }[process.platform];\nconst RAN = run(process.platform);\nexport const read = () => [TABLE, RAN];\n",
  "quiet/tables.py": "import sys\nfrom quiltor.infrastructure.platform import system\nTABLE = TABLES.get(system.os_name())\nRAN = run(sys.platform)\n\n\ndef read():\n    return TABLE, RAN\n",
  "quiet/fields.py": "def read(url, args):\n    return url.host == \"example.org\" or args.platform == args.other or url.host is None\n",
  "quiet/lib.rs": "// cfg(windows)\n/* cfg(unix) /* nested */ consts::OS */\nfn help() -> &'static str {\n    \"set cfg(target_os) in build.rs\"\n}\n#[cfg(feature = \"unix\")]\nfn other() {}\n",
  "quiet/a.ps1": "<#\nif ($IsWindows) {}\n#>\n# $env:OS\n",
  "quiet/a.cmd": "rem %OS%\n:: %OS%\n",
  "quiet/a.sh": "# uname $OSTYPE\n"
};
const QUIET_EXPECT = [
  "quiet/tables.mjs TABLE os process.platform",
  "quiet/tables.mjs RAN os process.platform",
  "quiet/tables.py TABLE os os_name()",
  "quiet/tables.py RAN os sys.platform"
];


let root;
let findings;

test.before(async () => {
  root = mkdtempSync(join(tmpdir(), "quiltor-closed-list-"));
  const files = Object.assign({}, QUIET, ...CASES.map((item) => item.files));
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
  assert.deepEqual(
    [...register.scope.extensions].sort(),
    Object.keys(SCANNER_BY_EXTENSION).sort(),
  );
});
