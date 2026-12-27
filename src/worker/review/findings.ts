import type { Severity } from "@/shared/api.ts";
import type { Side } from "@/worker/github/github-client.ts";
import type { DiffLine } from "./diff.ts";
import type { Report } from "./prompts.ts";
import type { ReviewedCode } from "./reviewed-code.ts";

export type { Severity };

export type Quote = {
    file: string;
    line: number;
    side: Side;
    quote: string;
    first?: number;
    last?: number;
};

export type Finding = {
    id: string;
    title: string;
    severity: Severity;
    cause: Quote;
    trigger: string;
    path: (Quote & { shows: string })[];
    actual: string;
    expected: string;
    assumes: string | null;
};

const MAX_TITLE = 200;
const MAX_TEXT = 1_000;
const MAX_QUOTE = 400;

type Found = Quote & { changed: boolean };

export function checkReport(report: Report, code: ReviewedCode): Finding | null {
    const [cause, ...path] = locateQuotes(report, code);
    if (!cause || !path.every((step) => step !== null)) return null;
    const chosen = chooseCause(cause, path);
    if (!chosen) return null;
    const steps = path.map((step, index) => ({
        ...plain(step),
        shows: short(report.path[index]!.shows, MAX_TEXT),
    }));
    return {
        id: crypto.randomUUID(),
        title: short(report.title, MAX_TITLE),
        severity: report.severity,
        cause: plain(chosen),
        trigger: short(report.trigger, MAX_TEXT),
        path: causeFirst(steps, chosen),
        actual: short(report.actual, MAX_TEXT),
        expected: short(report.expected, MAX_TEXT),
        assumes: short(report.assumes, MAX_TEXT) || null,
    };
}

const chooseCause = (cause: Found, path: Found[]): Found | null =>
    [cause, ...path].find(({ changed }) => changed) ?? null;

export const quotesChange = (report: Report, code: ReviewedCode): boolean =>
    locateQuotes(report, code).some((quote) => quote?.changed);

function locateQuotes(report: Report, code: ReviewedCode): (Found | null)[] {
    const texts = new Map<string, Searchable>();
    return [
        locate(code, texts, report.cause_file, report.cause_line, report.cause_quote),
        ...report.path.map(({ file, line, quote }) => locate(code, texts, file, line, quote)),
    ];
}

function causeFirst<T extends Quote>(steps: T[], cause: Quote): T[] {
    const at = steps.findIndex(
        ({ file, line, side }) => file === cause.file && line === cause.line && side === cause.side,
    );
    return at < 0 ? steps : [steps[at]!, ...steps.toSpliced(at, 1)];
}

const plain = ({ changed: _, ...quote }: Found): Quote => quote;

export const quotesOf = ({ cause, path }: Pick<Finding, "cause" | "path">) => ({
    cause: withoutRange(cause),
    path: path.map(withoutRange),
});

const withoutRange = <T extends Quote>({ first: _, last: __, ...quote }: T) => quote;

function squash(text: string): string {
    const trimmed = text.trim();
    return /[^\S ]|  /.test(trimmed) ? trimmed.replace(/\s+/g, " ") : trimmed;
}

const short = (text: string, max: number) => {
    const squashed = squash(text);
    return squashed.length > max ? `${squashed.slice(0, max - 1)}…` : squashed;
};

type Line = { text: string; line: number; side: Quote["side"]; changed: boolean; near: number };

function locate(
    code: ReviewedCode,
    texts: Map<string, Searchable>,
    file: string,
    line: number,
    quote: string,
): Found | null {
    const unnumbered = quote.replace(/^\s*\d+\|/gm, "");
    return (
        find(code, texts, file, line, unnumbered) ??
        find(code, texts, file, line, unnumbered.replace(/^\s*[+-]/gm, ""))
    );
}

function find(
    code: ReviewedCode,
    texts: Map<string, Searchable>,
    file: string,
    line: number,
    quote: string,
): Found | null {
    const wanted = squash(quote);
    if (wanted.length < 3 || !/\w/.test(wanted)) return null;
    const path = code.named(file);
    const diff = code.diff(path);
    let searchable = texts.get(path);
    if (!searchable) {
        const inDiff = diff?.hunks.map(({ lines }) => lines) ?? [];
        searchable = {
            now: joined(linesNow(code.text(path), inDiff)),
            removed: joined(removedLines(inDiff)),
        };
        texts.set(path, searchable);
    }
    const matches = [...search(searchable.now, wanted), ...search(searchable.removed, wanted)];
    const distance = (match: Line[]) => Math.abs(match[0]!.near - line);
    const isChanged = (match: Line[]) => match.some(({ changed }) => changed);
    const best = matches.sort(
        (a, b) => distance(a) - distance(b) || Number(isChanged(b)) - Number(isChanged(a)),
    )[0];
    if (!best) return null;
    const { line: at, side, changed } = best.find(({ changed }) => changed) ?? best[0]!;
    const text = best
        .map(({ text }) => text)
        .join("\n")
        .trim();
    const isCut = text.length > MAX_QUOTE;
    const kept = isCut ? `${text.slice(0, MAX_QUOTE - 1)}…` : text;
    const last = best[kept.split("\n").length - 1]!.line;
    return {
        file: diff?.path ?? path,
        line: at,
        side,
        changed,
        quote: kept,
        ...(last !== best[0]!.line && { first: best[0]!.line, last }),
    };
}

function linesNow(text: string | undefined, hunks: DiffLine[][]): Line[][] {
    const added = new Set(
        hunks.flatMap((lines) =>
            lines.flatMap(({ kind, after }) => (kind === "added" ? after! : [])),
        ),
    );
    const parts =
        text === undefined
            ? hunks.map((lines) =>
                  lines.flatMap(({ after, text }) => (after === null ? [] : { text, line: after })),
              )
            : [text.split("\n").map((text, index) => ({ text, line: index + 1 }))];
    return parts.map((lines) =>
        lines.map(({ text, line }) => ({
            text,
            line,
            side: "RIGHT",
            changed: added.has(line),
            near: line,
        })),
    );
}

function removedLines(hunks: DiffLine[][]): Line[][] {
    let next = 0;
    const parts: Line[][] = [];
    for (const lines of hunks.toReversed()) {
        parts.push([]);
        for (const { kind, text, before, after } of lines.toReversed()) {
            if (after !== null) next = after;
            if (kind === "removed") {
                parts.at(-1)!.push({
                    text,
                    line: before!,
                    side: "LEFT",
                    changed: true,
                    near: next || before!,
                });
            } else if (kind === "unchanged" && text.trim() && parts.at(-1)!.length > 0)
                parts.push([]);
        }
    }
    return parts.map((part) => part.reverse()).reverse();
}

type Joined = { lines: Line[]; starts: number[]; all: string };

type Searchable = { now: Joined; removed: Joined };

function joined(parts: Line[][]): Joined {
    const written: Joined = { lines: [], starts: [], all: "" };
    for (const part of parts) {
        for (const line of part) {
            const text = squash(line.text);
            if (text === "") continue;
            written.lines.push(line);
            written.starts.push(written.all.length);
            written.all += `${text} `;
        }
        written.all += "\n";
    }
    return written;
}

function search({ lines, starts, all }: Joined, wanted: string): Line[][] {
    const matches: Line[][] = [];
    let first = 0;
    for (let at = all.indexOf(wanted); at >= 0; at = all.indexOf(wanted, at + 1)) {
        while (first + 1 < starts.length && starts[first + 1]! <= at) first++;
        let last = first;
        while (last + 1 < starts.length && starts[last + 1]! < at + wanted.length) last++;
        matches.push(lines.slice(first, last + 1));
    }
    return matches;
}

const RANK: Record<Severity, number> = { High: 0, Medium: 1, Low: 2 };

export function countSeverities(findings: { severity: Severity }[]): Record<Severity, number> {
    const counts = { High: 0, Medium: 0, Low: 0 };
    for (const { severity } of findings) counts[severity]++;
    return counts;
}

export const mostSevereFirst = <T extends { severity: Severity }>(findings: T[]): T[] =>
    findings.toSorted((a, b) => RANK[a.severity] - RANK[b.severity]);
