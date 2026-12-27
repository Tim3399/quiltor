// T-281: every place the code branches on operating system, CPU architecture, webview engine
// or desktop-versus-browser is a finding; contracts/platform-branches.json lists each one with
// its reason. register.mjs does the comparison. Python is scanned by platform_branches_py.py
// in one child process, the JS/TS family through one TypeScript parser, Rust, shell, PowerShell
// and cmd in platform_lines.mjs. docs/quality/platform-branches.md lists what each one reads.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SyntaxKind } from "typescript/unstable/ast";
import { createSourceParser } from "./lib/ts_source.mjs";
import { unwrapExpression, walkWithSymbols } from "./lib/ts_symbols.mjs";
import { scanLineSource } from "./platform_lines.mjs";
import { listRegisterFiles, staleExemptions, trackedFiles } from "./register.mjs";

export const platformBranchKinds = Object.freeze([
  "os",
  "cpu-arch",
  "webview-engine",
  "desktop-vs-browser",
]);
export const platformBranchesRegisterPath = "contracts/platform-branches.json";

const here = dirname(fileURLToPath(import.meta.url));
const PYTHON_SCANNER = resolve(here, "platform_branches_py.py");
const PYTHON_LAUNCHER = resolve(here, "..", "dev", "python.mjs");

// The one list of what is scanned, and by what. The register's scope.extensions may only name
// these.
export const SCANNER_BY_EXTENSION = Object.freeze({
  ".py": "python",
  ".ts": "script",
  ".tsx": "script",
  ".mts": "script",
  ".cts": "script",
  ".js": "script",
  ".jsx": "script",
  ".mjs": "script",
  ".cjs": "script",
  ".rs": "rust",
  ".sh": "shell",
  ".bash": "shell",
  ".ps1": "powershell",
  ".cmd": "cmd",
  ".bat": "cmd",
});

// Property reads that answer "which OS / which CPU / which host" in JS.
const PROPERTY_QUERIES = new Map([
  ["process.platform", "os"],
  ["process.arch", "cpu-arch"],
  ["navigator.platform", "os"],
  ["navigator.userAgent", "os"],
  ["navigator.userAgentData", "os"],
]);
const NODE_OS_MODULES = new Set(["node:os", "os"]);
// `import { platform } from "node:process"` binds process.platform to a bare name.
const NODE_PROCESS_MODULES = new Set(["node:process", "process"]);
// Objects whose properties PROPERTY_QUERIES reads, for `const { platform } = process`.
const QUERY_OBJECTS = new Set(["process", "navigator"]);
const NODE_OS_QUERIES = new Map([
  ["platform", "os"],
  ["type", "os"],
  ["arch", "cpu-arch"],
  ["machine", "cpu-arch"],
]);
// A cheap textual superset of the queries, built from the tables above; the AST decides. Files
// that only pass on or import a constant are added later, by the constant's name.
const either = (names) => `(?:${[...new Set(names)].join("|")})`;
const QUERY_OBJECT = new RegExp(`\\b${either(QUERY_OBJECTS)}\\b`);
const PROPERTIES = either([...PROPERTY_QUERIES.keys()].map((query) => query.split(".")[1]));
// `….platform`, also behind a cast, or `{ platform } = process`.
const PROPERTY_READ = new RegExp(`\\.\\s*${PROPERTIES}\\b`);
const DESTRUCTURING = new RegExp(
  `\\}\\s*(?::[^=;]*)?=[(\\s]*(?:[\\w$]+\\s*\\??\\.\\s*)*${either(QUERY_OBJECTS)}\\b`,
);
const NODE_MODULE = new RegExp(`["']${either([...NODE_OS_MODULES, ...NODE_PROCESS_MODULES])}["']`);
const mayBranch = (text) =>
  (QUERY_OBJECT.test(text) && PROPERTY_READ.test(text)) ||
  DESTRUCTURING.test(text) ||
  NODE_MODULE.test(text) ||
  /\bpywebview\b/.test(text);

// A barrel that re-exports everything does not name the constant it passes on.
const STAR_EXPORT = /export\s*\*\s*from\s*["']\./;

const TYPE_CONTEXT = new Set([
  SyntaxKind.PropertySignature,
  SyntaxKind.TypeLiteral,
  SyntaxKind.InterfaceDeclaration,
  SyntaxKind.TypeAliasDeclaration,
  SyntaxKind.TypeReference,
  SyntaxKind.TypeQuery,
]);

function extensionOf(file) {
  const dot = file.lastIndexOf(".");
  return dot < 0 ? "" : file.slice(dot).toLowerCase();
}

function inTypeContext(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (TYPE_CONTEXT.has(current.kind)) return true;
    if (current.kind === SyntaxKind.SourceFile) return false;
  }
  return false;
}

function propertyChain(expression) {
  // `globalThis.window.pywebview` -> "globalThis.window.pywebview"; null when not a plain chain.
  // Casts, `!` and parentheses in between do not change what is read.
  const node = unwrapExpression(expression);
  if (node.kind === SyntaxKind.Identifier) return node.text;
  if (node.kind === SyntaxKind.PropertyAccessExpression) {
    const left = propertyChain(node.expression);
    return left === null ? null : `${left}.${node.name.text}`;
  }
  return null;
}

/** The module a `require("…")` call names, or null. */
function requiredModule(node) {
  if (
    node?.kind === SyntaxKind.CallExpression &&
    node.expression.kind === SyntaxKind.Identifier &&
    node.expression.text === "require" &&
    node.arguments.length === 1 &&
    node.arguments[0].kind === SyntaxKind.StringLiteral
  ) {
    return node.arguments[0].text;
  }
  return null;
}

/** `process` or `navigator` when a destructuring reads from one (also through globalThis). */
function queryObject(node) {
  const chain = node ? propertyChain(node) : null;
  if (chain === null) return null;
  const last = chain.slice(chain.lastIndexOf(".") + 1);
  return QUERY_OBJECTS.has(last) ? last : null;
}

/** Local names bound from Node's os and process modules, by import or by require. */
function nodeModuleBindings(sourceFile) {
  const nodeOs = { namespaces: new Set(), functions: new Map() };
  const nodeProcess = { namespaces: new Set(), names: new Map() };
  const bind = (module, local, imported) => {
    if (NODE_OS_MODULES.has(module)) {
      if (imported === null) nodeOs.namespaces.add(local);
      else if (NODE_OS_QUERIES.has(imported)) nodeOs.functions.set(local, imported);
    } else if (NODE_PROCESS_MODULES.has(module)) {
      if (imported === null) nodeProcess.namespaces.add(local);
      else if (PROPERTY_QUERIES.has(`process.${imported}`)) {
        nodeProcess.names.set(local, `process.${imported}`);
      }
    }
  };
  for (const statement of sourceFile.statements) {
    if (statement.kind === SyntaxKind.ImportDeclaration) {
      const module = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      if (!clause) continue;
      if (clause.name) bind(module, clause.name.text, null);
      const bindings = clause.namedBindings;
      if (bindings?.kind === SyntaxKind.NamespaceImport) bind(module, bindings.name.text, null);
      if (bindings?.kind === SyntaxKind.NamedImports) {
        for (const element of bindings.elements) {
          bind(module, element.name.text, (element.propertyName ?? element.name).text);
        }
      }
    } else if (statement.kind === SyntaxKind.VariableStatement) {
      for (const declaration of statement.declarationList.declarations) {
        const module = requiredModule(declaration.initializer);
        if (module === null) continue;
        if (declaration.name.kind === SyntaxKind.Identifier) {
          bind(module, declaration.name.text, null);
        } else if (declaration.name.kind === SyntaxKind.ObjectBindingPattern) {
          for (const element of declaration.name.elements) {
            if (element.name.kind !== SyntaxKind.Identifier) continue;
            bind(module, element.name.text, (element.propertyName ?? element.name).text);
          }
        }
      }
    }
  }
  return { nodeOs, nodeProcess };
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The one list above also says which files an import without their extension can name.
const SCRIPT_EXTENSIONS = Object.keys(SCANNER_BY_EXTENSION).filter(
  (extension) => SCANNER_BY_EXTENSION[extension] === "script",
);
const EMITTED_EXTENSION = new RegExp(`(?:${SCRIPT_EXTENSIONS.map(escapeRegExp).join("|")})$`);

function relativeTargets(file, specifier) {
  const base = posix.normalize(posix.join(posix.dirname(file), specifier));
  const stem = base.replace(EMITTED_EXTENSION, "");
  return [
    base,
    ...SCRIPT_EXTENSIONS.map((extension) => `${stem}${extension}`),
    ...SCRIPT_EXTENSIONS.map((extension) => `${base}/index${extension}`),
  ];
}

// The module-constant rule, the same for Python (platform_branches_py.py) and described in
// docs/quality/platform-branches.md: a constant stands for the platform when its value is the
// answer itself. A table or the result of another call holds a branch inside, which is already
// a finding, but reading it later is not another branch.
const ANSWER_METHODS = new Set([
  "test",
  "includes",
  "startsWith",
  "endsWith",
  "toLowerCase",
  "toUpperCase",
]);

function isAnswer(node, findings, sourceFile) {
  const current = unwrapExpression(node);
  const start = current.getStart(sourceFile);
  // The whole expression is the query; one that only starts with it is judged by its form.
  if (findings.some((finding) => finding.position === start && finding.end === current.end)) {
    return true;
  }
  switch (current.kind) {
    case SyntaxKind.BinaryExpression:
    case SyntaxKind.PrefixUnaryExpression:
    case SyntaxKind.ConditionalExpression:
    case SyntaxKind.TemplateExpression:
      return true;
    case SyntaxKind.PropertyAccessExpression:
      return isAnswer(current.expression, findings, sourceFile);
    case SyntaxKind.CallExpression:
      // `answer.toLowerCase()` or `/win/.test(answer)`, not a method on another call's result.
      return (
        current.expression.kind === SyntaxKind.PropertyAccessExpression &&
        ANSWER_METHODS.has(current.expression.name.text) &&
        [current.expression.expression, ...current.arguments].some((part) =>
          isAnswer(part, findings, sourceFile),
        )
      );
    default:
      return false;
  }
}

/** Module constants of a file: top-level bindings whose value is a platform answer. */
function moduleConstantsOf(sourceFile, findings) {
  const constants = new Map();
  for (const statement of sourceFile.statements) {
    if (statement.kind !== SyntaxKind.VariableStatement) continue;
    for (const declaration of statement.declarationList.declarations) {
      const value = declaration.initializer;
      if (declaration.name.kind !== SyntaxKind.Identifier || !value) continue;
      if (!isAnswer(value, findings, sourceFile)) continue;
      const inside = findings.find(
        (finding) => finding.position >= value.pos && finding.position < value.end,
      );
      if (inside) constants.set(declaration.name.text, inside.kind);
    }
  }
  return constants;
}

function scanScriptSource(file, sourceFile, constants, namespaces) {
  const findings = [];
  const { nodeOs, nodeProcess } = nodeModuleBindings(sourceFile);
  let at;

  const add = (node, kind, pattern) => {
    const position = node.getStart(sourceFile);
    findings.push({
      file,
      symbol: at.symbol(),
      kind,
      pattern,
      line: sourceFile.getLineAndCharacterOfPosition(position).line + 1,
      position,
      end: node.end,
    });
  };

  walkWithSymbols(sourceFile, (node, position) => {
    at = position;
    switch (node.kind) {
      case SyntaxKind.VariableDeclaration:
        if (node.name.kind === SyntaxKind.ObjectBindingPattern) {
          // `const { platform } = process`: the read happens here, once per property.
          const object = queryObject(node.initializer);
          if (object) {
            for (const element of node.name.elements) {
              const property = element.propertyName ?? element.name;
              if (property.kind !== SyntaxKind.Identifier) continue;
              const query = `${object}.${property.text}`;
              if (PROPERTY_QUERIES.has(query)) add(element, PROPERTY_QUERIES.get(query), query);
            }
          }
        }
        return true;
      case SyntaxKind.PropertyAccessExpression: {
        const chain = propertyChain(node);
        if (chain !== null) {
          for (const [query, kind] of PROPERTY_QUERIES) {
            if (chain === query || chain.endsWith(`.${query}`)) {
              add(node, kind, query);
              return false;
            }
          }
          if (node.name.text === "pywebview" && !inTypeContext(node)) {
            add(node, "desktop-vs-browser", "pywebview");
            return false;
          }
          if (
            node.expression.kind === SyntaxKind.Identifier &&
            nodeProcess.namespaces.has(node.expression.text) &&
            PROPERTY_QUERIES.has(`process.${node.name.text}`)
          ) {
            const query = `process.${node.name.text}`;
            add(node, PROPERTY_QUERIES.get(query), query);
            return false;
          }
          if (node.expression.kind === SyntaxKind.Identifier) {
            const space = namespaces.get(node.expression.text);
            if (space?.has(node.name.text)) {
              add(node, space.get(node.name.text), `ref:${node.name.text}`);
              return false;
            }
          }
        }
        break;
      }
      case SyntaxKind.CallExpression: {
        const callee = node.expression;
        if (
          callee.kind === SyntaxKind.PropertyAccessExpression &&
          callee.expression.kind === SyntaxKind.Identifier &&
          nodeOs.namespaces.has(callee.expression.text) &&
          NODE_OS_QUERIES.has(callee.name.text)
        ) {
          add(node, NODE_OS_QUERIES.get(callee.name.text), `os.${callee.name.text}()`);
        } else if (callee.kind === SyntaxKind.Identifier && nodeOs.functions.has(callee.text)) {
          const imported = nodeOs.functions.get(callee.text);
          add(node, NODE_OS_QUERIES.get(imported), `os.${imported}()`);
        }
        break;
      }
      case SyntaxKind.Identifier:
        if (node.text === "pywebview" && !inTypeContext(node) && isValueIdentifier(node)) {
          add(node, "desktop-vs-browser", "pywebview");
        } else if (nodeProcess.names.has(node.text) && isValueIdentifier(node)) {
          const query = nodeProcess.names.get(node.text);
          add(node, PROPERTY_QUERIES.get(query), query);
        } else if (
          constants.has(node.text) &&
          node.text !== at.defining &&
          isValueIdentifier(node)
        ) {
          const { kind, name } = constants.get(node.text);
          add(node, kind, `ref:${name}`);
        }
        return false;
      case SyntaxKind.ImportDeclaration:
      case SyntaxKind.ExportDeclaration:
        return false;
    }
    return true;
  });
  return findings;
}

function isValueIdentifier(node) {
  const parent = node.parent;
  if (!parent) return false;
  switch (parent.kind) {
    case SyntaxKind.PropertyAccessExpression:
      return parent.expression === node;
    case SyntaxKind.VariableDeclaration:
    case SyntaxKind.FunctionDeclaration:
    case SyntaxKind.Parameter:
    case SyntaxKind.PropertyAssignment:
    case SyntaxKind.PropertySignature:
    case SyntaxKind.PropertyDeclaration:
    case SyntaxKind.MethodDeclaration:
    case SyntaxKind.BindingElement:
      return parent.initializer === node;
    default:
      return !inTypeContext(node);
  }
}

function importedConstants(file, sourceFile, exportedByFile) {
  const constants = new Map();
  const namespaces = new Map();
  for (const statement of sourceFile.statements) {
    if (statement.kind !== SyntaxKind.ImportDeclaration) continue;
    const specifier = statement.moduleSpecifier.text;
    if (!specifier.startsWith(".")) continue;
    const target = relativeTargets(file, specifier).find((path) => exportedByFile.has(path));
    if (!target) continue;
    const exported = exportedByFile.get(target);
    const bindings = statement.importClause?.namedBindings;
    if (bindings?.kind === SyntaxKind.NamedImports) {
      for (const element of bindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (exported.has(imported)) {
          constants.set(element.name.text, { kind: exported.get(imported), name: imported });
        }
      }
    } else if (bindings?.kind === SyntaxKind.NamespaceImport) {
      namespaces.set(bindings.name.text, exported);
    }
  }
  return { constants, namespaces };
}

/**
 * Re-exports pass a constant on: `export { X } from "./a"`, `export * from "./a"`, and
 * `import { X } from "./a"; export { X }`.
 */
function reExportedConstants(file, sourceFile, exportedByFile) {
  const passed = new Map();
  const imported = importedConstants(file, sourceFile, exportedByFile).constants;
  for (const statement of sourceFile.statements) {
    if (statement.kind !== SyntaxKind.ExportDeclaration) continue;
    const specifier = statement.moduleSpecifier?.text;
    let source = null;
    if (specifier?.startsWith(".")) {
      const target = relativeTargets(file, specifier).find((path) => exportedByFile.has(path));
      source = target ? exportedByFile.get(target) : null;
      if (!source) continue;
    } else if (specifier) continue;
    if (!statement.exportClause) {
      for (const [name, kind] of source ?? []) passed.set(name, kind);
      continue;
    }
    if (statement.exportClause.kind !== SyntaxKind.NamedExports) continue;
    for (const element of statement.exportClause.elements) {
      const local = (element.propertyName ?? element.name).text;
      const kind = source ? source.get(local) : imported.get(local)?.kind;
      if (kind) passed.set(element.name.text, kind);
    }
  }
  return passed;
}

export function scanScripts(root, files, timings = {}) {
  const texts = new Map(files.map((file) => [file, readFileSync(resolve(root, file), "utf8")]));
  const chosen = new Set(files.filter((file) => mayBranch(texts.get(file))));
  const parser = createSourceParser({
    cwd: root,
    notParsed: "TypeScript did not parse",
    syntaxErrors: "TypeScript reported syntax errors in",
  });
  try {
    const parseStarted = performance.now();
    const sources = new Map();
    const exportedByFile = new Map();
    let paths = [...chosen];
    // Parse, collect the constants, and go on while their names lead to further files.
    parser.begin(paths.map((file) => resolve(root, file)));
    while (paths.length) {
      for (const file of paths) {
        const sourceFile = parser.parse(resolve(root, file), texts.get(file));
        sources.set(file, sourceFile);
        const direct = scanScriptSource(file, sourceFile, new Map(), new Map());
        const own = moduleConstantsOf(sourceFile, direct);
        if (own.size) exportedByFile.set(file, own);
      }
      for (let passedOn = true; passedOn; ) {
        passedOn = false;
        for (const [file, sourceFile] of sources) {
          const own = exportedByFile.get(file) ?? new Map();
          for (const [name, kind] of reExportedConstants(file, sourceFile, exportedByFile)) {
            if (own.has(name)) continue;
            own.set(name, kind);
            exportedByFile.set(file, own);
            passedOn = true;
          }
        }
      }
      paths = [];
      const names = [...new Set([...exportedByFile.values()].flatMap((map) => [...map.keys()]))];
      if (!names.length) break;
      const byName = new RegExp(`(?<![\\w$])(?:${names.map(escapeRegExp).join("|")})(?![\\w$])`);
      for (const file of files) {
        if (chosen.has(file)) continue;
        if (byName.test(texts.get(file)) || STAR_EXPORT.test(texts.get(file))) {
          chosen.add(file);
          paths.push(file);
        }
      }
      if (paths.length) parser.extend(paths.map((file) => resolve(root, file)));
    }
    timings.typescriptParse = performance.now() - parseStarted;

    const findings = [];
    for (const [file, sourceFile] of sources) {
      const own = new Map(
        [...(exportedByFile.get(file) ?? [])].map(([name, kind]) => [name, { kind, name }]),
      );
      const imported = importedConstants(file, sourceFile, exportedByFile);
      const constants = new Map([...own, ...imported.constants]);
      for (const finding of scanScriptSource(file, sourceFile, constants, imported.namespaces)) {
        const { position: _position, end: _end, ...rest } = finding;
        findings.push(rest);
      }
    }
    return findings;
  } finally {
    parser.close();
  }
}

export function scanLines(root, files) {
  return files.flatMap((file) =>
    scanLineSource(
      file,
      SCANNER_BY_EXTENSION[extensionOf(file)],
      readFileSync(resolve(root, file), "utf8"),
    ),
  );
}

export function scanPython(root, files) {
  if (!files.length) return Promise.resolve([]);
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [PYTHON_LAUNCHER, "--needs", "ast", PYTHON_SCANNER], {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0)
        reject(new Error(`Python platform scanner failed (${code}): ${stderr.trim()}`));
      else resolvePromise(JSON.parse(stdout));
    });
    child.stdin.end(JSON.stringify({ root, files }));
  });
}

/** Overrides move OS findings to their kind; a row that moves none is stale. */
function applyKindOverrides(findings, overrides) {
  const used = new Set();
  const moved = findings.map((finding) => {
    const row = overrides.find(
      (item) => item.file === finding.file && item.symbol === finding.symbol,
    );
    if (!row || finding.kind !== "os") return finding;
    used.add(row);
    return { ...finding, kind: row.kind };
  });
  const stale = overrides
    .filter((row) => !used.has(row))
    .map((row) => ({
      type: "stale-override",
      message: `stale-override: ${row.file} :: ${row.symbol} has no OS finding; remove the kindOverrides row`,
    }));
  return { findings: moved, stale };
}

/** All findings for a tree, the stale register rows, and how long each part took. */
export async function scanPlatformBranches(root, register) {
  const timings = {};
  let started = performance.now();
  const unknown = register.scope.extensions.filter((item) => !SCANNER_BY_EXTENSION[item]);
  if (unknown.length) {
    throw new Error(`scope.extensions lists ${unknown.join(", ")}, which no scanner reads.`);
  }
  const tracked = trackedFiles(root);
  const files = listRegisterFiles(root, register.scope, tracked);
  timings.fileList = performance.now() - started;
  const scannedBy = (language) =>
    files.filter((file) => SCANNER_BY_EXTENSION[extensionOf(file)] === language);
  const python = scannedBy("python");
  const scripts = scannedBy("script");
  const lines = files.filter((file) => !python.includes(file) && !scripts.includes(file));

  started = performance.now();
  const pythonFindings = scanPython(root, python).then((result) => {
    timings.python = performance.now() - started;
    return result;
  });
  // Let the child process start before the TypeScript work blocks the event loop.
  await new Promise((resolveTick) => setImmediate(resolveTick));
  const scriptStarted = performance.now();
  const scriptFindings = scanScripts(root, scripts, timings);
  timings.typescript = performance.now() - scriptStarted;
  const lineFindings = scanLines(root, lines);
  const all = [...(await pythonFindings), ...scriptFindings, ...lineFindings];
  const { findings, stale } = applyKindOverrides(all, register.kindOverrides ?? []);
  return {
    findings,
    stale: [...stale, ...staleExemptions(root, register.scope.exempt, tracked)],
    timings,
    fileCount: files.length,
  };
}
