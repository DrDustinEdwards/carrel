// The checks on save: deterministic, inside the app, and for catching errors
// early, never for deciding. Each takes a file and the book's context and returns findings; none
// refuses anything. A finding names the file's own line, so the editor can point at it.

import { parseFile } from "./frontmatter";
import {
  fileKindOf,
  readMeta,
  readingOrder,
  type CharacterEntry,
  type Meta,
  type PlaceEntry,
  type RuleEntry,
  type SceneHeader,
} from "./layout";
import { slopScan } from "@dustinedwards/site-runtime/prose";
import { sha256Hex } from "@dustinedwards/site-runtime/encoding";

import { errorMessage } from "@dustinedwards/site-runtime/log";
type CheckName = "header" | "continuity" | "timeline" | "world-rules" | "voice";

export type Finding = {
  path: string;
  check: CheckName;
  message: string;
  line: number | null;
  excerpt: string | null;
};

export type Bible = { characters: CharacterEntry[]; places: PlaceEntry[]; rules: RuleEntry[] };

export type SceneRow = { path: string; header: SceneHeader };

export type BookContext = {
  bible: Bible;
  /** Every scene's header, as the index holds it. The file being checked replaces its own row. */
  scenes: SceneRow[];
  /**
   * The author's own writing the voice scan reads a scene against: the passages in shared/voice/ and a few
   * of this book's finished scenes. A scene is never its own example.
   */
  examples: { path: string; text: string }[];
};

const DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/;

/** The days in a month of a year (February's 29 in a leap year). */
function daysIn(year: number, month: number): number {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** A story date, normalized so two compare as strings; null when it is not one. */
export function storyDate(value: string): string | null {
  const m = DATE.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi] = m;
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1 || day > daysIn(Number(y), month)) return null;
  return `${y}-${mo}-${d}T${h ?? "00"}:${mi ?? "00"}`;
}

function sameName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function findCharacter(bible: Bible, name: string): CharacterEntry | undefined {
  return bible.characters.find(
    (c) => sameName(c.name, name) || c.aliases.some((a) => sameName(a, name)),
  );
}

function findPlace(bible: Bible, name: string): PlaceEntry | undefined {
  return bible.places.find(
    (p) => sameName(p.name, name) || p.aliases.some((a) => sameName(a, name)),
  );
}

/** The line in the file where the header key sits, for a finding about it. */
function headerLine(source: string, key: string): number | null {
  const lines = source.split("\n");
  const i = lines.findIndex((l) => l.startsWith(`${key}:`));
  return i === -1 ? null : i + 1;
}

/** Every match of `re` in the body, with the file line it falls on. */
function matchesIn(body: string, bodyLine: number, re: RegExp): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  const lines = body.split("\n");
  lines.forEach((line, i) => {
    for (const m of line.matchAll(re)) out.push({ line: bodyLine + i, text: m[0] });
  });
  return out;
}

/** The header is where the other checks get their facts; a missing field makes them silent, so it is flagged. */
function checkHeader(
  path: string,
  source: string,
  header: SceneHeader,
  hasHeader: boolean,
): Finding[] {
  if (!hasHeader) {
    return [
      {
        path,
        check: "header",
        message: "This scene has no header, so the continuity and timeline checks cannot run.",
        line: 1,
        excerpt: null,
      },
    ];
  }
  const out: Finding[] = [];
  for (const key of ["pov", "date", "location"] as const) {
    if (!header[key])
      out.push({
        path,
        check: "header",
        message: `The header has no ${key}.`,
        line: headerLine(source, key) ?? 1,
        excerpt: null,
      });
  }
  for (const key of ["goal", "conflict", "outcome"] as const) {
    if (!header[key])
      out.push({
        path,
        check: "header",
        message: `The beats have no ${key} yet.`,
        line: headerLine(source, key) ?? 1,
        excerpt: null,
      });
  }
  if (header.date && !storyDate(header.date)) {
    out.push({
      path,
      check: "header",
      message: `The date "${header.date}" is not a story date; write it as 2031-04-12 or 2031-04-12 14:30.`,
      line: headerLine(source, "date"),
      excerpt: header.date,
    });
  }
  return out;
}

/** Continuity: everyone present is in the bible and alive (and born) at the scene's date; the location exists. */
export function checkContinuity(
  path: string,
  source: string,
  header: SceneHeader,
  bible: Bible,
): Finding[] {
  const out: Finding[] = [];
  const date = storyDate(header.date);
  const present = [...new Set([header.pov, ...header.characters].filter(Boolean))];
  for (const name of present) {
    const key = name === header.pov && !header.characters.includes(name) ? "pov" : "characters";
    const character = findCharacter(bible, name);
    if (!character) {
      out.push({
        path,
        check: "continuity",
        message: `${name} is in this scene but not in the bible (bible/characters/).`,
        line: headerLine(source, key),
        excerpt: name,
      });
      continue;
    }
    const died = storyDate(character.died);
    const born = storyDate(character.born);
    if (date && died && died < date) {
      out.push({
        path,
        check: "continuity",
        message: `${character.name} died ${character.died}, before this scene (${header.date}), and is present in it.`,
        line: headerLine(source, key),
        excerpt: name,
      });
    }
    if (date && born && born > date) {
      out.push({
        path,
        check: "continuity",
        message: `${character.name} is born ${character.born}, after this scene (${header.date}), and is present in it.`,
        line: headerLine(source, key),
        excerpt: name,
      });
    }
  }
  if (header.location && !findPlace(bible, header.location)) {
    out.push({
      path,
      check: "continuity",
      message: `The location "${header.location}" is not in the bible (bible/places/).`,
      line: headerLine(source, "location"),
      excerpt: header.location,
    });
  }
  return out;
}

/** Timeline: a scene dated before the scene it follows is flagged, unless its header says flashback: true. */
export function checkTimeline(
  path: string,
  source: string,
  header: SceneHeader,
  scenes: SceneRow[],
): Finding[] {
  const date = storyDate(header.date);
  if (!date || header.flashback) return [];
  const ordered = readingOrder(scenes.filter((s) => s.path !== path).concat({ path, header }));
  const at = ordered.findIndex((s) => s.path === path);
  // The last scene before this one on the main line: a flashback does not move the story's clock.
  for (let i = at - 1; i >= 0; i--) {
    const prev = ordered[i]!;
    const prevDate = storyDate(prev.header.date);
    if (prev.header.flashback || !prevDate) continue;
    if (date < prevDate) {
      return [
        {
          path,
          check: "timeline",
          message: `Dated ${header.date}, before the scene it follows (${prev.path}, ${prev.header.date}), and not marked flashback: true.`,
          line: headerLine(source, "date"),
          excerpt: header.date,
        },
      ];
    }
    return [];
  }
  return [];
}

const MAX_PATTERN = 200;
/** The most prose a rule pattern is run over: a pattern the engine cannot finish quickly must not stall a save. */
const MAX_SCANNED = 100_000;
/** A group that repeats inside a repeated group, `(a+)+`, the shape whose backtracking grows without bound. */
const NESTED_REPEAT = /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*[+*{]/;

/** A rule's pattern as an expression, or why it is refused. Rule files can be written by an AI, so a pattern is never trusted to be cheap. */
function compilePattern(pattern: string): RegExp | string {
  if (pattern.length > MAX_PATTERN) return `is longer than ${MAX_PATTERN} characters`;
  if (NESTED_REPEAT.test(pattern))
    return "repeats a group inside a repeated group, which can run without end";
  try {
    return new RegExp(pattern, "giu");
  } catch (error) {
    return `is not a valid expression: ${errorMessage(error)}`;
  }
}

/** World rules: each rule's forbidden patterns, matched against the scene's prose. */
export function checkWorldRules(path: string, source: string, rules: RuleEntry[]): Finding[] {
  const parsed = parseFile(source);
  const { bodyLine } = parsed;
  const body = parsed.body.slice(0, MAX_SCANNED);
  const out: Finding[] = [];
  for (const rule of rules) {
    for (const pattern of rule.forbidden) {
      const re = compilePattern(pattern);
      if (typeof re === "string") continue; // Reported on the rule's own file by checkRuleFile.
      for (const m of matchesIn(body, bodyLine, re)) {
        if (m.text === "") continue;
        out.push({
          path,
          check: "world-rules",
          message: `Breaks the rule "${rule.name}" (forbidden: ${pattern}).`,
          line: m.line,
          excerpt: m.text,
        });
      }
    }
  }
  return out;
}

/** A rule file whose pattern will not compile would never flag anything, so that is flagged on the rule. */
export function checkRuleFile(path: string, source: string, rule: RuleEntry): Finding[] {
  const out: Finding[] = [];
  for (const pattern of rule.forbidden) {
    const compiled = compilePattern(pattern);
    if (typeof compiled === "string")
      out.push({
        path,
        check: "world-rules",
        message: `The pattern ${pattern.slice(0, 80)} ${compiled}, so it matches nothing.`,
        line: headerLine(source, "forbidden"),
        excerpt: pattern.slice(0, 200),
      });
  }
  return out;
}

/**
 * The voice scan (site-runtime slopScan): the spans of a scene that read unlike the author's own examples,
 * sentence length against their spread, a model's filler, a model's word they never use, a joiner dash.
 * No global word list: a word the author uses is never flagged. It flags; it never refuses a save.
 */
export function checkVoice(
  path: string,
  source: string,
  examples: BookContext["examples"],
): Finding[] {
  const { body, bodyLine } = parseFile(source);
  const own = examples.filter((e) => e.path !== path).map((e) => e.text);
  return slopScan(body, own, { firstLine: bodyLine }).findings.map((f) => ({
    path,
    check: "voice",
    message: f.say,
    line: f.line,
    excerpt: f.excerpt,
  }));
}

export function checkNovelFile(path: string, source: string, context: BookContext): Finding[] {
  const kind = fileKindOf(path);
  const parsed = parseFile(source);
  const meta: Meta = readMeta(path, parsed.data, Object.keys(parsed.data).length > 0);
  if (meta.kind === "rule") return checkRuleFile(path, source, meta.entry);
  if (kind !== "scene" || meta.kind !== "scene") return [];
  return [
    ...checkHeader(path, source, meta.header, meta.hasHeader),
    ...checkContinuity(path, source, meta.header, context.bible),
    ...checkTimeline(path, source, meta.header, context.scenes),
    ...checkWorldRules(path, source, context.bible.rules),
    ...checkVoice(path, source, context.examples),
  ];
}

/**
 * The key that keeps a dismissal: the same check saying the same thing about the same words. The
 * nth repeat of an identical finding gets its own key, so dismissing one does not hide the others.
 */
export async function fingerprints(found: Finding[]): Promise<string[]> {
  const seen = new Map<string, number>();
  return Promise.all(
    found.map(async (f) => {
      const base = JSON.stringify([f.check, f.message, f.excerpt]);
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      return sha256Hex(`${base}#${n}`);
    }),
  );
}
