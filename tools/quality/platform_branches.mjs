// T-281: every place the code branches on operating system, CPU architecture, webview engine
// or desktop-versus-browser is a finding; contracts/platform-branches.json lists each one with
// its reason. register.mjs does the comparison. Python is scanned by platform_branches_py.py
// in one child process, TS/TSX/MJS/JS through one TypeScript project-API instance, Rust and
// the shell scripts line by line with comments removed.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SyntaxKind } from "typescript/unstable/ast";
import { API } from "typescript/unstable/sync";
import { listRegisterFiles } from "./register.mjs";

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

const SCRIPT_EXTENSIONS = new Set([".ts", ".tsx", ".mjs", ".js"]);
const LINE_EXTENSIONS = new Set([".rs", ".sh", ".ps1", ".cmd"]);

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
]);
// A cheap textual superset; the AST decides. Files that only import a constant are added in
// a second pass, by the constant's name.
const SCRIPT_TRIGGER = new RegExp(
  [
    /process\s*\??\.\s*(?:platform|arch)\b/,
    /navigator\s*\??\.\s*(?:platform|userAgent)/,
    /\bpywebview\b/,
    /["'](?:node:)?(?:os|process)["']/,
    // Destructuring: `const { platform } = process`, `= globalThis.navigator`.
    /\b(?:platform|arch|userAgent)\b[^}]*\}\s*=\s*(?:[\w$]+\s*\??\.\s*)*(?:process|navigator)\b/,
  ]
    .map((part) => part.source)
    .join("|"),
);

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

function propertyChain(node) {
  // `globalThis.window.pywebview` -> "globalThis.window.pywebview"; null when not a plain chain.
  if (node.kind === SyntaxKind.Identifier) return node.text;
  if (node.kind === SyntaxKind.PropertyAccessExpression) {
    const left = propertyChain(node.expression);
    return left === null ? null : `${left}.${node.name.text}`;
  }
  return null;
}

function isFunctionLike(node) {
  return node && [SyntaxKind.ArrowFunction, SyntaxKind.FunctionExpression].includes(node.kind);
}

function wrapsFunction(node) {
  // `memo(function Y…)`, `forwardRef((…) => …)`: the bound name is the symbol.
  if (isFunctionLike(node)) return true;
  if (node?.kind === SyntaxKind.CallExpression) return node.arguments.some(wrapsFunction);
  if (node?.kind === SyntaxKind.AsExpression || node?.kind === SyntaxKind.SatisfiesExpression) {
    return wrapsFunction(node.expression);
  }
  return false;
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

function relativeTargets(file, specifier) {
  const base = posix.normalize(posix.join(posix.dirname(file), specifier));
  const stem = base.replace(/\.(?:mjs|js|ts|tsx)$/, "");
  return [
    base,
    ...[".ts", ".tsx", ".mjs", ".js"].map((extension) => `${stem}${extension}`),
    ...["index.ts", "index.tsx", "index.mjs", "index.js"].map((name) => `${base}/${name}`),
  ];
}

// A constant only stands for the platform when its value is the answer itself: a comparison,
// a negation, a choice, the property read, or a `.test()`/`.includes()` on it. A table or the
// result of running a command (`RUNTIMES = {...}`, `run = spawnSync(...)`) holds a branch
// inside, which is already a finding, but reading it later is not another branch.
const ANSWER_METHODS = new Set(["test", "includes", "startsWith", "endsWith"]);

function answersPlatform(node) {
  let current = node;
  while (
    [
      SyntaxKind.ParenthesizedExpression,
      SyntaxKind.AsExpression,
      SyntaxKind.SatisfiesExpression,
    ].includes(current.kind)
  ) {
    current = current.expression;
  }
  switch (current.kind) {
    case SyntaxKind.BinaryExpression:
    case SyntaxKind.PrefixUnaryExpression:
    case SyntaxKind.ConditionalExpression:
    case SyntaxKind.PropertyAccessExpression:
      return true;
    case SyntaxKind.CallExpression:
      return (
        current.expression.kind === SyntaxKind.PropertyAccessExpression &&
        ANSWER_METHODS.has(current.expression.name.text)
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
      if (declaration.name.kind !== SyntaxKind.Identifier || !declaration.initializer) continue;
      if (!answersPlatform(declaration.initializer)) continue;
      const start = declaration.initializer.pos;
      const end = declaration.initializer.end;
      const inside = findings.find(
        (finding) => finding.position >= start && finding.position < end,
      );
      if (inside) constants.set(declaration.name.text, inside.kind);
    }
  }
  return constants;
}

function scanScriptSource(file, sourceFile, constants, namespaces) {
  const findings = [];
  const scope = [];
  let defining = null;
  const { nodeOs, nodeProcess } = nodeModuleBindings(sourceFile);

  const symbol = () => (scope.length ? scope.join(".") : (defining ?? "<module>"));
  const add = (node, kind, pattern) => {
    const position = node.getStart(sourceFile);
    findings.push({
      file,
      symbol: symbol(),
      kind,
      pattern,
      line: sourceFile.getLineAndCharacterOfPosition(position).line + 1,
      position,
    });
  };
  const nested = (name, node) => {
    scope.push(name);
    node.forEachChild(visit);
    scope.pop();
  };

  function visit(node) {
    switch (node.kind) {
      case SyntaxKind.FunctionDeclaration:
        return nested(node.name?.text ?? "default", node);
      case SyntaxKind.ClassDeclaration:
        return nested(node.name?.text ?? "default", node);
      case SyntaxKind.MethodDeclaration:
      case SyntaxKind.GetAccessor:
      case SyntaxKind.SetAccessor:
        return nested(node.name.text ?? node.name.getText(sourceFile), node);
      case SyntaxKind.Constructor:
        return nested("constructor", node);
      case SyntaxKind.ExportAssignment:
        if (!scope.length) return nested("default", node);
        break;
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
        if (node.name.kind === SyntaxKind.Identifier) {
          if (!scope.length && node.parent.parent.parent?.kind === SyntaxKind.SourceFile) {
            defining = node.name.text;
            node.forEachChild(visit);
            defining = null;
            return;
          }
          if (wrapsFunction(node.initializer)) return nested(node.name.text, node);
        }
        break;
      case SyntaxKind.PropertyAccessExpression: {
        const chain = propertyChain(node);
        if (chain !== null) {
          for (const [query, kind] of PROPERTY_QUERIES) {
            if (chain === query || chain.endsWith(`.${query}`)) {
              add(node, kind, query);
              return;
            }
          }
          if (node.name.text === "pywebview" && !inTypeContext(node)) {
            add(node, "desktop-vs-browser", "pywebview");
            return;
          }
          if (
            node.expression.kind === SyntaxKind.Identifier &&
            nodeProcess.namespaces.has(node.expression.text) &&
            PROPERTY_QUERIES.has(`process.${node.name.text}`)
          ) {
            const query = `process.${node.name.text}`;
            add(node, PROPERTY_QUERIES.get(query), query);
            return;
          }
          if (node.expression.kind === SyntaxKind.Identifier) {
            const space = namespaces.get(node.expression.text);
            if (space?.has(node.name.text)) {
              add(node, space.get(node.name.text), `ref:${node.name.text}`);
              return;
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
        } else if (constants.has(node.text) && node.text !== defining && isValueIdentifier(node)) {
          const { kind, name } = constants.get(node.text);
          add(node, kind, `ref:${name}`);
        }
        return;
      case SyntaxKind.ImportDeclaration:
      case SyntaxKind.ExportDeclaration:
        return;
    }
    node.forEachChild(visit);
  }

  visit(sourceFile);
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
    case SyntaxKind.ImportSpecifier:
    case SyntaxKind.ExportSpecifier:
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

/** Re-exports (`export { X } from "./a"`, `export * from "./a"`) pass a constant on. */
function reExportedConstants(file, sourceFile, exportedByFile) {
  const passed = new Map();
  for (const statement of sourceFile.statements) {
    if (statement.kind !== SyntaxKind.ExportDeclaration || !statement.moduleSpecifier) continue;
    const specifier = statement.moduleSpecifier.text;
    if (!specifier.startsWith(".")) continue;
    const target = relativeTargets(file, specifier).find((path) => exportedByFile.has(path));
    if (!target) continue;
    if (!statement.exportClause) {
      for (const [name, kind] of exportedByFile.get(target)) passed.set(name, kind);
      continue;
    }
    if (statement.exportClause.kind !== SyntaxKind.NamedExports) continue;
    for (const element of statement.exportClause.elements) {
      const imported = (element.propertyName ?? element.name).text;
      const kind = exportedByFile.get(target).get(imported);
      if (kind) passed.set(element.name.text, kind);
    }
  }
  return passed;
}

function openSources(compiler, root, files) {
  const absolute = files.map((file) => resolve(root, file));
  const snapshot = compiler.updateSnapshot({ openFiles: absolute });
  const sources = new Map();
  for (const [index, file] of files.entries()) {
    const project = snapshot.getDefaultProjectForFile(absolute[index]);
    const sourceFile = project?.program.getSourceFile(absolute[index]);
    if (!sourceFile) throw new Error(`TypeScript did not parse ${file}`);
    if (project.program.getSyntacticDiagnostics(absolute[index]).length) {
      throw new Error(`TypeScript reported syntax errors in ${file}`);
    }
    sources.set(file, sourceFile);
  }
  return { snapshot, sources };
}

export function scanScripts(root, files, timings = {}) {
  const texts = new Map(files.map((file) => [file, readFileSync(resolve(root, file), "utf8")]));
  const first = files.filter((file) => SCRIPT_TRIGGER.test(texts.get(file)));
  const started = performance.now();
  const compiler = new API({ cwd: root });
  timings.typescriptStart = performance.now() - started;
  const snapshots = [];
  try {
    const parseStarted = performance.now();
    const opened = openSources(compiler, root, first);
    snapshots.push(opened.snapshot);
    const sources = opened.sources;

    // Pass 1: direct findings, from which the module constants follow.
    const exportedByFile = new Map();
    for (const [file, sourceFile] of sources) {
      const direct = scanScriptSource(file, sourceFile, new Map(), new Map());
      const own = moduleConstantsOf(sourceFile, direct);
      if (own.size) exportedByFile.set(file, own);
    }
    // Pass 2: files that only import a constant match by its name.
    const names = [...new Set([...exportedByFile.values()].flatMap((map) => [...map.keys()]))];
    if (names.length) {
      const byName = new RegExp(`\\b(?:${names.join("|")})\\b`);
      const more = files.filter(
        (file) =>
          !sources.has(file) && (byName.test(texts.get(file)) || STAR_EXPORT.test(texts.get(file))),
      );
      if (more.length) {
        const extra = openSources(compiler, root, [...sources.keys(), ...more]);
        snapshots.push(extra.snapshot);
        for (const file of more) sources.set(file, extra.sources.get(file));
      }
    }
    // Barrels found in pass 2 pass a constant on, so their importers count too.
    for (const [file, sourceFile] of sources) {
      const passed = reExportedConstants(file, sourceFile, exportedByFile);
      if (passed.size)
        exportedByFile.set(file, new Map([...(exportedByFile.get(file) ?? []), ...passed]));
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
        const { position: _position, ...rest } = finding;
        findings.push(rest);
      }
    }
    return findings;
  } finally {
    for (const snapshot of snapshots) snapshot.dispose();
    compiler.close();
  }
}

const RUST_PATTERNS = [
  [/\bcfg!?\(\s*target_os\b/g, "os", "cfg(target_os)"],
  [/\btarget_arch\b/g, "cpu-arch", "target_arch"],
  [/\btarget_family\b/g, "os", "target_family"],
  [/\bcfg!?\(\s*(?:windows|unix)\s*\)/g, "os", "cfg(windows|unix)"],
];
const SHELL_PATTERNS = [
  [/\buname\b/g, "os", "uname"],
  [/\$Is(?:Windows|MacOS|Linux)\b/g, "os", "$IsWindows|$IsMacOS|$IsLinux"],
  [/\$env:OS\b/gi, "os", "$env:OS"],
  [/\$OSTYPE\b/g, "os", "$OSTYPE"],
];

function stripLineComment(line, extension) {
  if (extension === ".rs") return line.replace(/\/\/.*$/, "");
  if (extension === ".cmd") return /^\s*(?:rem\b|::)/i.test(line) ? "" : line;
  return line.replace(/(^|\s)#.*$/, "$1");
}

export function scanLines(root, files) {
  const findings = [];
  for (const file of files) {
    const extension = extensionOf(file);
    const patterns = extension === ".rs" ? RUST_PATTERNS : SHELL_PATTERNS;
    const lines = readFileSync(resolve(root, file), "utf8").split(/\r?\n/);
    let fn = "<module>";
    let blockComment = false;
    for (const [index, raw] of lines.entries()) {
      let line = raw;
      if (extension === ".rs") {
        if (blockComment) {
          const close = line.indexOf("*/");
          if (close < 0) continue;
          line = line.slice(close + 2);
          blockComment = false;
        }
        line = line.replace(/\/\*.*?\*\//g, "");
        const open = line.indexOf("/*");
        if (open >= 0) {
          line = line.slice(0, open);
          blockComment = true;
        }
        const named = /\bfn\s+([A-Za-z_]\w*)/.exec(line);
        if (named) fn = named[1];
      }
      line = stripLineComment(line, extension);
      for (const [pattern, kind, label] of patterns) {
        for (const _match of line.matchAll(pattern)) {
          findings.push({ file, symbol: fn, kind, pattern: label, line: index + 1 });
        }
      }
    }
  }
  return findings;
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

function applyKindOverrides(findings, overrides) {
  const webview = new Set(overrides.map((item) => `${item.file}\u0000${item.symbol}`));
  return findings.map((finding) =>
    finding.kind === "os" && webview.has(`${finding.file}\u0000${finding.symbol}`)
      ? { ...finding, kind: "webview-engine" }
      : finding,
  );
}

/** All findings for a tree, plus how long each part took. */
export async function scanPlatformBranches(root, register) {
  const timings = {};
  let started = performance.now();
  const files = listRegisterFiles(root, register.scope);
  timings.fileList = performance.now() - started;
  const python = files.filter((file) => extensionOf(file) === ".py");
  const scripts = files.filter((file) => SCRIPT_EXTENSIONS.has(extensionOf(file)));
  const lines = files.filter((file) => LINE_EXTENSIONS.has(extensionOf(file)));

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
  const findings = [...(await pythonFindings), ...scriptFindings, ...lineFindings];
  return {
    findings: applyKindOverrides(findings, register.kindOverrides ?? []),
    timings,
    fileCount: files.length,
  };
}
