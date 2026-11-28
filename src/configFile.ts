/**
 * Reads and changes single keys in the small config files developer tools use, keeping
 * everything else in the file (comments, order, other keys) exactly as it was.
 *
 * - npmrc:  key=value                       (~/.npmrc)
 * - ini:    key = value, optional [section] (pip.conf, .wgetrc)
 * - yarnrc: key "value"                     (~/.yarnrc, Yarn 1)
 * - yaml:   key: value, top level only      (~/.yarnrc.yml, ~/.condarc)
 */
export type ConfigFormat = 'npmrc' | 'ini' | 'yarnrc' | 'yaml';

interface Line {
  key: string;
  value: string;
}

function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      return JSON.parse(v) as string;
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1).replace(/''/g, "'");
  }
  return v;
}

function parseLine(format: ConfigFormat, line: string): Line | undefined {
  if (/^\s*([#;]|$)/.test(line)) {
    return undefined;
  }
  let m: RegExpExecArray | null;
  switch (format) {
    case 'npmrc':
    case 'ini':
      m = /^\s*([^=\s[][^=]*?)\s*=\s*(.*?)\s*$/.exec(line);
      return m ? { key: m[1], value: unquote(m[2]) } : undefined;
    case 'yarnrc':
      m = /^\s*("[^"]+"|[^\s"]+)\s+(.*?)\s*$/.exec(line);
      return m ? { key: unquote(m[1]), value: unquote(m[2]) } : undefined;
    case 'yaml':
      // Top-level keys only: an indented line belongs to the key above it.
      m = /^([A-Za-z0-9_.-]+|"[^"]+"):(?:\s+(.*?))?\s*$/.exec(line);
      return m ? { key: unquote(m[1]), value: unquote((m[2] ?? '').replace(/\s+#.*$/, '')) } : undefined;
  }
}

function formatLine(format: ConfigFormat, key: string, value: string): string {
  switch (format) {
    case 'npmrc':
      return `${key}=${value}`;
    case 'ini':
      return `${key} = ${value}`;
    case 'yarnrc':
      return `${key} ${JSON.stringify(value)}`;
    case 'yaml':
      return `${key}: ${/^[\w./~-]+$/.test(value) && !/^(true|false|yes|no|null|~|[\d.]+)$/i.test(value) ? value : JSON.stringify(value)}`;
  }
}

const SECTION = /^\s*\[([^\]]+)\]\s*$/;

/** Line range [start, end) of a section's body, or of the top level when `section` is undefined. */
function region(format: ConfigFormat, lines: string[], section: string | undefined): { start: number; end: number } | undefined {
  const sections = format === 'ini' || format === 'npmrc';
  if (!section) {
    if (!sections) {
      return { start: 0, end: lines.length };
    }
    const first = lines.findIndex((l) => SECTION.test(l));
    return { start: 0, end: first === -1 ? lines.length : first };
  }
  const header = lines.findIndex((l) => SECTION.exec(l)?.[1].trim().toLowerCase() === section.toLowerCase());
  if (header === -1) {
    return undefined;
  }
  const next = lines.findIndex((l, i) => i > header && SECTION.test(l));
  return { start: header + 1, end: next === -1 ? lines.length : next };
}

function sameKey(format: ConfigFormat, a: string, b: string): boolean {
  return format === 'yaml' || format === 'yarnrc' ? a === b : a.toLowerCase() === b.toLowerCase();
}

export function getKey(text: string | undefined, format: ConfigFormat, section: string | undefined, key: string): string | undefined {
  if (text === undefined) {
    return undefined;
  }
  const lines = text.split(/\r?\n/);
  const r = region(format, lines, section);
  let value: string | undefined;
  for (let i = r?.start ?? 0; r && i < r.end; i++) {
    const parsed = parseLine(format, lines[i]);
    if (parsed && sameKey(format, parsed.key, key)) {
      value = parsed.value; // the last one wins, as in npm and configparser
    }
  }
  return value;
}

/** Sets (or with undefined, removes) one key. Returns undefined when a file that did not exist would stay empty. */
export function setKey(text: string | undefined, format: ConfigFormat, section: string | undefined, key: string, value: string | undefined): string | undefined {
  const eol = text?.includes('\r\n') ? '\r\n' : '\n';
  const lines = text === undefined || text === '' ? [] : text.split(/\r?\n/);
  const hadFinalNewline = lines.length > 0 && lines[lines.length - 1] === '';
  if (hadFinalNewline) {
    lines.pop();
  }
  const r = region(format, lines, section);
  const matches: number[] = [];
  for (let i = r?.start ?? 0; r && i < r.end; i++) {
    const parsed = parseLine(format, lines[i]);
    if (parsed && sameKey(format, parsed.key, key)) {
      matches.push(i);
    }
  }
  if (value === undefined) {
    for (const i of matches.reverse()) {
      lines.splice(i, 1);
    }
  } else if (matches.length) {
    lines[matches[0]] = formatLine(format, key, value);
    for (const i of matches.slice(1).reverse()) {
      lines.splice(i, 1);
    }
  } else if (r) {
    let at = r.end;
    while (at > r.start && lines[at - 1].trim() === '') {
      at--;
    }
    lines.splice(at, 0, formatLine(format, key, value));
  } else {
    while (lines.length && lines[lines.length - 1].trim() === '') {
      lines.pop();
    }
    lines.push(...(lines.length ? [''] : []), `[${section}]`, formatLine(format, key, value));
  }
  if (text === undefined && lines.every((l) => l.trim() === '')) {
    return undefined;
  }
  return lines.length ? lines.join(eol) + eol : '';
}
