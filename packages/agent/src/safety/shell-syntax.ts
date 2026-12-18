/**
 * Reading a command line the way a shell does, for the command guard (`commands.ts`): where it
 * splits into commands, the words each one is, what it redirects to, and which word is the real
 * command under wrappers like `sudo` or `env`. Nothing here decides what is allowed.
 */

/** Prefixes that say something about *how* to run a command, not *what* to run. */
const WRAPPERS = new Set([
  "builtin",
  "command",
  "doas",
  "env",
  "exec",
  "ionice",
  "nice",
  "nohup",
  "stdbuf",
  "sudo",
  "time",
  "timeout",
  "xargs",
]);

/**
 * Wrapper options whose value is the next word: in `sudo -u root rm -rf /` the command is `rm`,
 * not `root`. Options that take no value, or carry theirs after `=`, are skipped as one word.
 */
const WRAPPER_VALUE_OPTIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    "sudo",
    new Set([
      ...["-C", "-D", "-g", "-h", "-p", "-R", "-r", "-T", "-t", "-U", "-u"],
      ...["--chdir", "--chroot", "--close-from", "--command-timeout", "--group", "--host"],
      ...["--other-user", "--prompt", "--role", "--type", "--user"],
    ]),
  ],
  ["doas", new Set(["-C", "-u"])],
  // `-S` splits its value into the command env runs; see `strip`.
  ["env", new Set(["-C", "-S", "-u", "--chdir", "--split-string", "--unset"])],
  ["exec", new Set(["-a"])],
  ["ionice", new Set(["-c", "-n", "-P", "-p", "-u", "--class", "--classdata", "--pgid", "--pid"])],
  ["nice", new Set(["-n", "--adjustment"])],
  ["stdbuf", new Set(["-e", "-i", "-o", "--error", "--input", "--output"])],
  ["timeout", new Set(["-k", "-s", "--kill-after", "--signal"])],
  [
    "xargs",
    new Set([
      ...["-a", "-d", "-E", "-I", "-L", "-n", "-P", "-s", "--arg-file", "--delimiter"],
      ...["--max-args", "--max-chars", "--max-lines", "--max-procs"],
    ]),
  ],
]);

const NO_VALUE_OPTIONS: ReadonlySet<string> = new Set();

const SHELLS = new Set(["ash", "bash", "dash", "sh", "zsh"]);

/** A shell's long options whose value is the next word. */
const SHELL_FILE_OPTIONS = new Set(["--init-file", "--rcfile"]);

/** A segment as both rule sets read it: where it redirects to, and the real command under it. */
export type ParsedSegment = {
  redirects: string[];
  hereStrings: string[];
  name: string | undefined;
  args: string[];
};

export function parseSegment(segment: string): ParsedSegment {
  const tokens = tokenize(segment);
  // The word after an operator is a file or a here-string, wherever the redirect sits: in
  // `>log rm -rf /` the command is `rm`.
  const words = strip(
    tokens.filter((token, i) => !token.op && !tokens[i - 1]?.op).map((token) => token.value),
  );
  const head = words[0];
  return {
    redirects: wordsAfter(tokens, (op) => op.startsWith(">")),
    hereStrings: wordsAfter(tokens, (op) => op === "<<<"),
    name: head === undefined ? undefined : basename(head),
    args: words.slice(1),
  };
}

/**
 * What a segment runs as text rather than as words: a shell's `-c` script, a here-string fed to a
 * shell, and what `eval` is given. Each is a command in disguise.
 */
export function scriptsRun({ hereStrings, name, args }: ParsedSegment): string[] {
  if (name === "eval") return [(args[0] === "--" ? args.slice(1) : args).join(" ")];
  if (name === undefined || !SHELLS.has(name)) return [];
  const script = shellScript(args);
  return script === undefined ? hereStrings : [script, ...hereStrings];
}

/**
 * The script a shell is told to run with `-c`, read the way the shell reads it: `c` may sit in a
 * cluster (`-lc`, `-ec`), each `o` or `O` in a cluster takes the next word as its value, in order
 * (`-oO pipefail extglob`), and the script is the first word left after the options rather than
 * the word after `-c`, so `bash -c -e '…'` and `bash -oc pipefail '…'` hide nothing. Without `-c`,
 * the first word is a script file, which has no text here to inspect.
 */
function shellScript(args: readonly string[]): string | undefined {
  let command = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--") return command ? args[i + 1] : undefined;
    if (!/^[-+]./.test(arg)) return command ? arg : undefined;
    if (arg.startsWith("--")) {
      if (SHELL_FILE_OPTIONS.has(arg)) i += 1;
      continue;
    }
    if (arg.startsWith("-") && arg.includes("c")) command = true;
    i += arg.match(/[oO]/g)?.length ?? 0;
  }
  return undefined;
}

/* ---------------------------------------------------------------- shell shapes */

type Token = { value: string; op: boolean };

/**
 * Splits a command line into the commands a shell would actually run.
 *
 * Command substitutions are returned as extra segments rather than left in place: their
 * contents run as commands, and that is exactly where something blocked would be hidden.
 */
export function splitSegments(input: string): string[] {
  const segments: string[] = [];
  const substituted: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let i = 0;

  const flush = (): void => {
    if (current.trim() !== "") segments.push(current.trim());
    current = "";
  };

  // Whether the last character was an unquoted, unescaped `<` or `>`: in `2>&1` the `&` names a
  // descriptor, while in `a\>&b` it ends a command.
  let afterRedirect = false;

  while (i < input.length) {
    const ch = input[i] as string;
    const redirected = afterRedirect;
    afterRedirect = false;

    // Single quotes suppress everything, including substitution.
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }

    if (ch === "\\") {
      current += ch + (input[i + 1] ?? "");
      i += 2;
      continue;
    }

    // Substitution expands inside double quotes too, so this runs before the quote branch.
    if (ch === "$" && input[i + 1] === "(") {
      const end = closingParen(input, i + 1);
      if (end !== -1) {
        substituted.push(...splitSegments(input.slice(i + 2, end)));
        i = end + 1;
        continue;
      }
    }
    if (ch === "`") {
      const end = input.indexOf("`", i + 1);
      if (end !== -1) {
        substituted.push(...splitSegments(input.slice(i + 1, end)));
        i = end + 1;
        continue;
      }
    }

    if (quote === '"') {
      current += ch;
      if (ch === '"') quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      i += 1;
      continue;
    }

    if (ch === ";" || ch === "\n") {
      flush();
      i += 1;
      continue;
    }
    if ((ch === "&" && !redirected) || ch === "|") {
      flush();
      i += input[i + 1] === ch ? 2 : 1;
      continue;
    }

    current += ch;
    afterRedirect = ch === "<" || ch === ">";
    i += 1;
  }

  flush();
  return [...segments, ...substituted];
}

function closingParen(input: string, open: number): number {
  let depth = 0;
  for (let i = open; i < input.length; i += 1) {
    if (input[i] === "(") depth += 1;
    else if (input[i] === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Splits one segment into words, dropping quotes and keeping redirects as operators. */
function tokenize(segment: string): Token[] {
  const tokens: Token[] = [];
  let current = "";
  let started = false;
  let quote: '"' | "'" | null = null;

  const push = (): void => {
    if (started) tokens.push({ value: current, op: false });
    current = "";
    started = false;
  };

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i] as string;

    if (quote !== null) {
      if (ch === quote) quote = null;
      else {
        current += ch;
        started = true;
      }
      continue;
    }
    if (ch === "\\") {
      current += segment[i + 1] ?? "";
      started = true;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      push();
      continue;
    }
    if (ch === ">" || ch === "<") {
      // Digits written against a redirect name a descriptor (`2>log`), not a word of the command.
      if (/^\d+$/.test(current)) {
        current = "";
        started = false;
      }
      push();
      // `<<<` is a here-string; `>>` and `<<` append and start a here-document.
      let run = 1;
      while (run < (ch === "<" ? 3 : 2) && segment[i + run] === ch) run += 1;
      tokens.push({ value: ch.repeat(run), op: true });
      i += run - 1;
      continue;
    }

    current += ch;
    started = true;
  }

  push();
  return tokens;
}

/**
 * The word after each operator `matches` picks: after `>` or `>>`, a file the command is about to
 * write; after `<<<`, text fed to it as input.
 */
function wordsAfter(tokens: readonly Token[], matches: (op: string) => boolean): string[] {
  const words: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as Token;
    const next = tokens[i + 1];
    if (token.op && matches(token.value) && next !== undefined && !next.op) words.push(next.value);
  }
  return words;
}

/** Removes leading `VAR=value` assignments and wrapper commands to reach the real head. */
function strip(words: readonly string[]): string[] {
  let rest = [...words];

  while (rest.length > 0) {
    const first = rest[0] as string;

    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) {
      rest = rest.slice(1);
      continue;
    }
    const wrapper = basename(first);
    if (WRAPPERS.has(wrapper)) {
      const takesValue = WRAPPER_VALUE_OPTIONS.get(wrapper) ?? NO_VALUE_OPTIONS;
      rest = rest.slice(1);
      // `timeout 5 …` and `nice -n 10 …` carry their own arguments before the real command.
      while (rest.length > 0 && /^(-|\d+(\.\d+)?[smhd]?$)/.test(rest[0] as string)) {
        const { option, value, used } = readOption(rest, takesValue);
        rest = rest.slice(used);
        // `env -S 'rm -rf /'` splits its value into the command it runs.
        if (option === "-S" || option === "--split-string") {
          const split = tokenize(value ?? "").filter((token) => !token.op);
          rest = [...split.map((token) => token.value), ...rest];
          break;
        }
      }
      continue;
    }
    break;
  }

  return rest;
}

/**
 * The option at the front of `words` as getopt reads it. In a cluster, the first letter that takes
 * a value takes the rest of the cluster, or the next word when it is last: `sudo -iu root`,
 * `xargs -0I {}`, `env -S'…'`. A long option takes its value after `=` or as the next word.
 */
function readOption(
  words: readonly string[],
  takesValue: ReadonlySet<string>,
): { option?: string; value?: string | undefined; used: number } {
  const word = words[0] as string;
  if (word.startsWith("--")) {
    const equals = word.indexOf("=");
    if (equals !== -1)
      return { option: word.slice(0, equals), value: word.slice(equals + 1), used: 1 };
    return takesValue.has(word) ? { option: word, value: words[1], used: 2 } : { used: 1 };
  }
  if (!word.startsWith("-")) return { used: 1 };
  for (let i = 1; i < word.length; i += 1) {
    const option = `-${word[i]}`;
    if (!takesValue.has(option)) continue;
    const attached = word.slice(i + 1);
    return attached === ""
      ? { option, value: words[1], used: 2 }
      : { option, value: attached, used: 1 };
  }
  return { used: 1 };
}

function basename(command: string): string {
  return command.slice(command.lastIndexOf("/") + 1);
}
