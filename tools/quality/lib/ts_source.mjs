/** One TypeScript parser per checker, fed from snapshots of the current files. */
import { resolve } from "node:path";
import { version as typescriptVersion } from "typescript";
// TypeScript 7 intentionally exports only version metadata at its package root.
// Its compiler Program/AST client is currently exposed by this explicit package
// export; ts_source.test.mjs pins that dependency until TS publishes a stable
// replacement.
import { API } from "typescript/unstable/sync";

/** The parser every checker is built on. */
export const sourceParserContract = Object.freeze({
  package: "typescript",
  version: typescriptVersion,
  api: "typescript/unstable/sync",
});

/**
 * `notParsed` and `syntaxErrors` start the two error messages; the absolute path follows them.
 */
export function createSourceParser({ notParsed, syntaxErrors, cwd = process.cwd() }) {
  const compiler = new API({ cwd });
  let compilerSnapshot;
  const openFiles = new Set();
  // Files the snapshot of the current check run covers; undefined outside a run.
  let runFiles;
  // Snapshots extend() replaced: the trees parsed from them stay readable until close().
  const kept = [];

  function replaceSnapshot(change) {
    const nextSnapshot = compiler.updateSnapshot(change);
    compilerSnapshot?.dispose();
    compilerSnapshot = nextSnapshot;
  }

  /**
   * Parse every file of one check run from a single snapshot: TypeScript resolves the whole project
   * again for each snapshot. TypeScript keeps the text of an open file even when everything is
   * invalidated, so files opened before are closed first; a later run in the same process sees the
   * files as they are then. A file outside `paths` still gets its own snapshot.
   * The run ends with end().
   */
  function begin(paths) {
    const files = new Set(paths.map((path) => resolve(path)));
    if (openFiles.size) {
      replaceSnapshot({ closeFiles: [...openFiles], fileChanges: { invalidateAll: true } });
      openFiles.clear();
    }
    replaceSnapshot({ openFiles: [...files], fileChanges: { invalidateAll: true } });
    for (const file of files) openFiles.add(file);
    runFiles = files;
  }

  /**
   * Add files to the run without loading the project again. Trees parsed before stay valid,
   * which a further begin() does not promise.
   */
  function extend(paths) {
    const files = paths.map((path) => resolve(path));
    const next = compiler.updateSnapshot({ openFiles: files });
    kept.push(compilerSnapshot);
    compilerSnapshot = next;
    for (const file of files) {
      openFiles.add(file);
      runFiles.add(file);
    }
  }

  function end() {
    runFiles = undefined;
  }

  function withRunSnapshot(paths, run) {
    begin(paths);
    try {
      return run();
    } finally {
      end();
    }
  }

  /** The syntax tree of `file`, refused unless its text is `source` and it has no syntax error. */
  function parse(file, source) {
    const absolute = resolve(file);
    if (!runFiles?.has(absolute)) {
      replaceSnapshot(
        openFiles.has(absolute)
          ? { fileChanges: { invalidateAll: true } }
          : { openFiles: [absolute] },
      );
      openFiles.add(absolute);
    }
    const project = compilerSnapshot.getDefaultProjectForFile(absolute);
    const sourceFile = project?.program.getSourceFile(absolute);
    if (!project || !sourceFile || sourceFile.text !== source) {
      throw new Error(`${notParsed} ${absolute}`);
    }
    if (project.program.getSyntacticDiagnostics(absolute).length) {
      throw new Error(`${syntaxErrors} ${absolute}`);
    }
    return sourceFile;
  }

  function close() {
    end();
    for (const snapshot of kept.splice(0)) snapshot.dispose();
    compilerSnapshot?.dispose();
    compilerSnapshot = undefined;
    openFiles.clear();
    compiler.close();
  }

  return { begin, extend, end, withRunSnapshot, parse, close };
}
