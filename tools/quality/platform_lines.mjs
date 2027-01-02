// T-281: the line-based half of the platform-branch scanner: Rust, shell, PowerShell and cmd.
// What it reads is listed in docs/quality/platform-branches.md.

/** `text` with the match replaced by blanks, keeping the line breaks so line numbers hold. */
function blank(text) {
  return text.replace(/[^\n]/g, " ");
}

/** Rust source without comments and without the contents of string and char literals. */
function blankRust(source) {
  const token =
    /\/\/[^\n]*|\/\*|(?<![A-Za-z0-9_])b?r(#*)"[\s\S]*?"\1|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[^'\n]+|[^'\\\n])'/g;
  let out = "";
  let done = 0;
  for (let match = token.exec(source); match; match = token.exec(source)) {
    let end = token.lastIndex;
    if (match[0] === "/*") {
      // Block comments nest in Rust.
      const mark = /\/\*|\*\//g;
      mark.lastIndex = end;
      let depth = 1;
      end = source.length;
      for (let next = mark.exec(source); next; next = mark.exec(source)) {
        depth += next[0] === "/*" ? 1 : -1;
        if (!depth) {
          end = mark.lastIndex;
          break;
        }
      }
      token.lastIndex = end;
    }
    out += source.slice(done, match.index) + blank(source.slice(match.index, end));
    done = end;
  }
  return out + source.slice(done);
}

/** The end of the condition that opens at `open`: its `)`, or for cfg_attr the first comma. */
function conditionEnd(code, open, firstArgumentOnly) {
  let depth = 0;
  for (let index = open; index < code.length; index += 1) {
    if (code[index] === "(") depth += 1;
    else if (code[index] === ")") {
      depth -= 1;
      if (!depth) return index;
    } else if (code[index] === "," && depth === 1 && firstArgumentOnly) return index;
  }
  return code.length;
}

// The item an outer attribute stands on, through further attributes and the item's modifiers.
const RUST_ITEM =
  /^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:(?:async|unsafe|const|extern)\s+)*(?:fn|mod|struct|enum|trait|impl|const|static(?:\s+mut)?|type|union|use)\s+([A-Za-z_]\w*)/;

/** The index after the `]` that closes the bracket at `open`. */
function afterBracket(code, open) {
  let depth = 0;
  for (let index = open; index < code.length; index += 1) {
    if (code[index] === "[") depth += 1;
    else if (code[index] === "]") {
      depth -= 1;
      if (!depth) return index + 1;
    }
  }
  return code.length;
}

/** The name of the item directly below the attribute that holds `at`; a statement is none. */
function itemBelow(code, at) {
  let rest = afterBracket(code, code.lastIndexOf("[", at));
  for (;;) {
    const next = /^\s*#\[/.exec(code.slice(rest));
    if (!next) return RUST_ITEM.exec(code.slice(rest))?.[1];
    rest = afterBracket(code, rest + next[0].length - 1);
  }
}

const RUST_PREDICATES = [
  [/\btarget_os\b/g, "os", "cfg(target_os)"],
  [/\btarget_arch\b/g, "cpu-arch", "target_arch"],
  [/\btarget_family\b/g, "os", "target_family"],
  [/\b(?:windows|unix)\b/g, "os", "cfg(windows|unix)"],
];
const RUST_CONSTANTS = /\bconsts::(OS|ARCH|FAMILY)\b/g;

function scanRust(file, source) {
  const code = blankRust(source);
  const findings = [];
  const lineAt = (index) => code.slice(0, index).split("\n").length;
  const functionAbove = (index) =>
    [...code.slice(0, index).matchAll(/\bfn\s+([A-Za-z_]\w*)/g)].at(-1)?.[1] ?? "<module>";
  const add = (index, symbol, kind, pattern) =>
    findings.push({ file, symbol, kind, pattern, line: lineAt(index) });

  for (const match of code.matchAll(/\bcfg(_attr)?\s*!?\s*\(/g)) {
    const open = match.index + match[0].length - 1;
    const end = conditionEnd(code, open, Boolean(match[1]));
    // An outer attribute belongs to the item below it, not to the function above.
    const attribute = /#\[\s*$/.test(code.slice(0, match.index));
    const item = attribute ? itemBelow(code, match.index) : undefined;
    const symbol = item ?? functionAbove(match.index);
    const condition = code.slice(open, end);
    for (const [pattern, kind, label] of RUST_PREDICATES) {
      for (const found of condition.matchAll(pattern)) {
        add(open + found.index, symbol, kind, label);
      }
    }
  }
  for (const found of code.matchAll(RUST_CONSTANTS)) {
    const kind = found[1] === "ARCH" ? "cpu-arch" : "os";
    add(found.index, functionAbove(found.index), kind, `env::consts::${found[1]}`);
  }
  return findings;
}

const hashComment = (line) => line.replace(/(^|\s)#.*$/, "$1");
const SCRIPT_LANGUAGES = {
  shell: {
    strip: (source) => source.split(/\r?\n/).map(hashComment),
    patterns: [
      [/\buname\b/g, "os", "uname"],
      [/\$\{?OSTYPE\b/g, "os", "$OSTYPE"],
    ],
  },
  powershell: {
    strip: (source) =>
      source
        .replace(/<#[\s\S]*?#>/g, blank)
        .split(/\r?\n/)
        .map(hashComment),
    patterns: [
      [/\$Is(?:Windows|MacOS|Linux)\b/gi, "os", "$IsWindows|$IsMacOS|$IsLinux"],
      [/\$env:OS\b/gi, "os", "$env:OS"],
    ],
  },
  cmd: {
    strip: (source) =>
      source.split(/\r?\n/).map((line) => (/^\s*@?(?:rem\b|::)/i.test(line) ? "" : line)),
    patterns: [
      [/%OS(?::[^%\s]*)?%/gi, "os", "%OS%"],
      [/%PROCESSOR_ARCHITE(?:CTURE|W6432)%/gi, "cpu-arch", "%PROCESSOR_ARCHITECTURE%"],
    ],
  },
};

/** Findings of one file of a line-based language: rust, shell, powershell or cmd. */
export function scanLineSource(file, language, source) {
  if (language === "rust") return scanRust(file, source);
  const { strip, patterns } = SCRIPT_LANGUAGES[language];
  return strip(source).flatMap((line, index) =>
    patterns.flatMap(([pattern, kind, label]) =>
      [...line.matchAll(pattern)].map(() => ({
        file,
        symbol: "<module>",
        kind,
        pattern: label,
        line: index + 1,
      })),
    ),
  );
}
