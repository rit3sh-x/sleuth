import { declarationsAround, definitionsOf, numberedFile } from "./declarations.ts";
import { changedLines, diffText, type FileDiff } from "./diff.ts";
import { importsOf } from "./imports.ts";
import { unawaitedCalls } from "./promises.ts";
import { isTest, type ReviewedCode } from "./reviewed-code.ts";

const MAX_GROUP_LENGTH = 16_000;
const MAX_IMPORTED_LENGTH = 14_000;
const MAX_WHOLE_IMPORT_LENGTH = 5_000;
const MAX_CALLERS = 25;
const MAX_CALLER_LENGTH = 200;
const MIN_NAME_LENGTH = 3;
const MAX_NAMES = 40;
const MAX_DESCRIPTION_LENGTH = 4_000;
const MAX_LISTED_PATHS = 6_000;
const MAX_VALIDATION_LENGTH = 26_000;
const MAX_CHANGED_LENGTH = 4_000;
const MAX_CHANGED_LINE_LENGTH = 400;
const LINES_AROUND = 40;

export function groupFiles(code: ReviewedCode, paths: string[], maxGroups: number): string[][] {
    const groups: string[][] = [];
    let length = Infinity;
    for (const path of paths) {
        if (groups.length > maxGroups) break;
        const isLong = (wholeText(code, path)?.length ?? 0) > MAX_GROUP_LENGTH;
        const own = isLong ? Infinity : changedFile(code, path).length;
        if (length + own > MAX_GROUP_LENGTH) {
            groups.push([]);
            length = 0;
        }
        groups.at(-1)!.push(path);
        length += own;
    }
    return groups;
}

type About = {
    title: string;
    description: string;
    paths: string[];
    files: {
        path: string;
        previousPath?: string;
        reviewed: boolean;
        skipped?: string;
        unread?: string;
    }[];
};

export function aboutPullRequest(
    code: ReviewedCode,
    { title, description, paths, files }: About,
): string {
    const all = code.paths();
    const { searched, all: worthwhile } = code.coverage();
    const renamed = files.flatMap(({ path, previousPath, reviewed, skipped, unread }) =>
        previousPath && !reviewed && !skipped && !unread ? `${previousPath} to ${path}` : [],
    );
    return `Pull request: ${title}
${description.slice(0, MAX_DESCRIPTION_LENGTH)}

Changed files: ${some(paths)}${renamed.length > 0 ? `\nRenamed without other changes: ${some(renamed)}` : ""}
All files: ${some(all)}${
        searched < worthwhile
            ? `\nThis repository is too large to search in full. search_code and the lists of callers cover ${searched} of ${worthwhile} files, those nearest to the change.`
            : ""
    }`;
}

function some(paths: string[]): string {
    let length = 0;
    const cut = paths.findIndex((path) => (length += path.length + 2) > MAX_LISTED_PATHS);
    return cut < 0
        ? paths.join(", ")
        : `${paths.slice(0, cut).join(", ")} and ${paths.length - cut} more`;
}

export function analysisContext(code: ReviewedCode, paths: string[]): string {
    const unawaited = unawaitedCalls(code, paths);
    return `${paths.map((path) => changedFile(code, path)).join("\n\n")}

Unchanged code that the files above import:
${importedCode(code, paths) || "none"}

Other files that use the functions touched here:
${callers(code, paths) || "none"}${
        unawaited
            ? `\n\nNew lines that call an async function without await. Say for each what happens then:\n${unawaited}`
            : ""
    }`;
}

const wholeText = (code: ReviewedCode, path: string): string | undefined =>
    ["added", "removed"].includes(code.diff(path)!.status) ? undefined : code.text(path);

function changedFile(code: ReviewedCode, path: string): string {
    const diff = code.diff(path)!;
    const text = wholeText(code, path);
    const whole = text === undefined ? "" : `\nWhole file after the change:\n${numberedFile(text)}`;
    return `=== ${path} (${diff.status})\nDiff:\n${diffText(diff)}${whole}`;
}

export function changesIn(code: ReviewedCode, files: string[]): string {
    const diffs = new Set(files.flatMap((file) => code.diff(code.named(file)) ?? []));
    return [...diffs]
        .map((diff) => {
            const lines = changedLines(diff)
                .filter(({ text }) => text.trim())
                .map(
                    ({ kind, text }) =>
                        (kind === "added" ? "+" : "-") + text.slice(0, MAX_CHANGED_LINE_LENGTH),
                );
            let length = 0;
            const cut = lines.findIndex((line) => (length += line.length + 1) > MAX_CHANGED_LENGTH);
            const shown =
                cut < 0 ? lines : [...lines.slice(0, cut), `(${lines.length - cut} more lines)`];
            return [diff.path, ...shown].join("\n");
        })
        .join("\n\n");
}

function importedCode(code: ReviewedCode, paths: string[]): string {
    const wanted = new Map<string, { names: Set<string>; uses: number }>();
    for (const path of paths) {
        const changed = changedLines(code.diff(path)!)
            .map(({ text }) => text)
            .join("\n");
        const words = new Set(changed.match(/[\w$]+/g));
        for (const { path: imported, names } of importsOf(path, code.text(path) ?? "", code)) {
            if (paths.includes(imported) || isTest(imported)) continue;
            const known = wanted.get(imported) ?? { names: new Set(), uses: 0 };
            for (const name of names) known.names.add(name);
            known.uses += names.filter((name) => words.has(name)).length;
            wanted.set(imported, known);
        }
    }
    let shown = "";
    for (const [path, { names }] of [...wanted].sort(([, a], [, b]) => b.uses - a.uses)) {
        const text = code.text(path);
        if (text === undefined) continue;
        const body =
            text.length <= MAX_WHOLE_IMPORT_LENGTH
                ? numberedFile(text)
                : definitionsOf(text, [...names]);
        if (!body || shown.length + body.length > MAX_IMPORTED_LENGTH) continue;
        shown += `--- ${path}\n${body}\n\n`;
    }
    return shown.trimEnd();
}

function callers(code: ReviewedCode, paths: string[]): string {
    const names = [...new Set(paths.flatMap((path) => touchedNames(code, path)))].slice(
        0,
        MAX_NAMES,
    );
    if (names.length === 0) return "";
    const any = new RegExp(`\\b(?:${names.join("|")})\\b`, "g");
    const found: { path: string; line: string }[] = [];
    for (const { path, text } of code.searched()) {
        if (paths.includes(path)) continue;
        for (const { line, number } of linesWith(text, any)) {
            found.push({
                path,
                line: `${path}:${number}| ${line.trim().slice(0, MAX_CALLER_LENGTH)}`,
            });
        }
    }
    const isImporter = new Map(
        [...new Set(found.map(({ path }) => path))].map((path) => [
            path,
            importsOf(path, code.text(path)!, code).some((each) => paths.includes(each.path)),
        ]),
    );
    const rank = ({ path }: { path: string }) =>
        (isImporter.get(path) ? 0 : 1) + (isTest(path) ? 2 : 0);
    const sorted = found.sort((a, b) => rank(a) - rank(b));
    const left = sorted.length - MAX_CALLERS;
    return [
        ...sorted.slice(0, MAX_CALLERS).map(({ line }) => line),
        ...(left > 0 ? [`and ${left} more lines`] : []),
    ].join("\n");
}

function touchedNames(code: ReviewedCode, path: string): string[] {
    const diff = code.diff(path)!;
    const names = new Set<string>();
    for (const { kind, text } of changedLines(diff)) {
        if (kind === "removed") for (const name of declarationsAround(text, [1])) names.add(name);
    }
    const text = code.text(path);
    if (text !== undefined) {
        for (const name of declarationsAround(text, changedPlaces(diff))) names.add(name);
    }
    return [...names].filter((name) => name.length >= MIN_NAME_LENGTH && /^\w+$/.test(name));
}

function changedPlaces({ hunks }: FileDiff): Set<number> {
    const places = new Set<number>();
    for (const { lines } of hunks) {
        let next = 0;
        for (const { kind, after } of lines.toReversed()) {
            if (after !== null) next = after;
            if (kind !== "unchanged" && next > 0) places.add(next);
        }
    }
    return places;
}

export function* linesWith(
    text: string,
    pattern: RegExp,
): Generator<{ line: string; number: number }> {
    let number = 1;
    let counted = 0;
    let end = -1;
    for (const { index } of text.matchAll(pattern)) {
        if (index <= end) continue;
        const start = text.lastIndexOf("\n", index - 1) + 1;
        for (
            let at = text.indexOf("\n", counted);
            at >= 0 && at < start;
            at = text.indexOf("\n", at + 1)
        ) {
            number++;
        }
        counted = start;
        end = text.indexOf("\n", index);
        if (end < 0) end = text.length;
        yield { line: text.slice(start, end), number };
    }
}

export function validationContext(
    code: ReviewedCode,
    places: Map<string, number[]>,
    { changed, read }: { changed: string; read: string[] },
): string {
    const imported = [...places.keys(), changed].flatMap((path) =>
        importsOf(path, code.text(path) ?? "", code).map((each) => each.path),
    );
    let shown = "";
    for (const path of new Set([...places.keys(), changed, ...read, ...imported])) {
        const text = code.text(path);
        if (text === undefined) continue;
        const left = MAX_VALIDATION_LENGTH - shown.length;
        const whole = numberedFile(text);
        const body = whole.length <= left ? whole : excerpt(whole, places.get(path) ?? []);
        if (!body || body.length > left) continue;
        shown += `--- ${path}\n${body}\n\n`;
    }
    return shown.trimEnd();
}

function excerpt(whole: string, places: number[]): string {
    const lines = whole.split("\n");
    const kept = lines.filter((_, index) =>
        places.some((place) => Math.abs(place - index - 1) <= LINES_AROUND),
    );
    return kept.length > 0 ? `(Only parts of this file.)\n${kept.join("\n")}` : "";
}
