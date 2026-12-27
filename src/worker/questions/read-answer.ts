import type { Quote } from "@/worker/review/findings.ts";

export type AnswerPart =
    | { text: string }
    | { file: string; line: number; side: Quote["side"]; step: number | null }
    | { notFound: string };

export type Answer = {
    parts: AnswerPart[];
    notChecked: string | null;
};

const MAX_ANSWER = 4_000;
const MAX_NOT_CHECKED = 600;
const NOT_CHECKED = /^[ \t*_#>-]*NOT CHECKED:\**/gim;
const NOTHING = /^(?:nothing|none|n\/a|no|-)?[\s.]*$/i;
const CITATION = /\[step (\d{1,3})\]|:(\d{1,7})(?:[-–]L?\d{1,7})?(?![\w:/])/gi;
const MAX_PATH = 300;

export type Shown = ReadonlyMap<string, ReadonlySet<number>>;

export function readAnswer(
    reply: string,
    {
        steps,
        shown,
        exists,
        cutOff,
    }: {
        steps: Quote[];
        shown: Shown;
        exists: (path: string) => boolean;
        cutOff: boolean;
    },
): Answer {
    const last = [...reply.matchAll(NOT_CHECKED)].at(-1);
    const notChecked = last && plain(reply.slice(last.index + last[0].length));
    const whole = plain(last ? reply.slice(0, last.index) : reply);
    const text = shorten(whole, MAX_ANSWER);
    const isCut = text !== whole || (cutOff && !last);
    return {
        parts: cite(text, new Evidence(steps, shown, exists), isCut),
        notChecked:
            notChecked && !NOTHING.test(notChecked) ? shorten(notChecked, MAX_NOT_CHECKED) : null,
    };
}

export const isCited = ({ parts }: Answer): boolean => parts.some((part) => "file" in part);

function cite(text: string, evidence: Evidence, isCut: boolean): AnswerPart[] {
    const parts: AnswerPart[] = [];
    const say = (text: string) => {
        const last = parts.at(-1);
        if (last && "text" in last) last.text += text;
        else if (text) parts.push({ text });
    };
    let left = text;
    let done = 0;
    const end = isCut ? text.replace(/…$/, "").length : Infinity;
    for (const { 0: whole, 1: number, 2: line, index } of text.matchAll(CITATION)) {
        const after = index + whole.length;
        const cited = number
            ? {
                  part: evidence.step(Number(number)) ?? {
                      notFound: whole.slice(1, -1),
                  },
                  from: index,
                  to: after,
              }
            : text[after] === "]"
              ? inBrackets(left, done, index, after, Number(line), evidence)
              : after < end
                ? inSentence(text, done, index, after, Number(line), evidence)
                : null;
        if (!cited || cited.from < done) continue;
        const { part, from, to } = cited;
        say(text.slice(done, from));
        parts.push(part);
        left = left.slice(0, from) + "\0".repeat(to - from) + left.slice(to);
        done = to;
    }
    say(text.slice(done));
    return parts;
}

type Cited = { part: AnswerPart; from: number; to: number } | null;

function inBrackets(
    text: string,
    done: number,
    colon: number,
    after: number,
    line: number,
    evidence: Evidence,
): Cited {
    const start = Math.max(text.lastIndexOf("\n", colon) + 1, colon - MAX_PATH);
    for (
        let at = text.indexOf("[", Math.max(start, done));
        at >= 0 && at < colon;
        at = text.indexOf("[", at + 1)
    ) {
        const part = evidence.line(text.slice(at + 1, colon), line);
        if (part) return { part, from: at, to: after + 1 };
    }
    let open = colon - 1;
    for (let depth = 0; open >= start; open--) {
        if (text[open] === "]") depth++;
        else if (text[open] === "[" && depth-- === 0) break;
    }
    if (open < start) return null;
    const from = Math.max(open + 1, text.lastIndexOf("\0", colon) + 1);
    const inside = text.slice(from, colon);
    const file = evidence.fileBefore(inside);
    const words = file === null ? inside : inside.slice(0, -file.length);
    const part =
        file !== null && !evidence.couldBePath(words, file) ? evidence.line(file, line) : null;
    if (part) return { part, from: colon - file!.length, to: after };
    if (/\s/.test(inside) && !/[./]/.test(inside)) return null;
    if (from === open + 1)
        return {
            part: { notFound: text.slice(from, after) },
            from: open,
            to: after + 1,
        };
    const first = from + /^[\s,;&]*/.exec(inside)![0].length;
    return {
        part: { notFound: text.slice(first, after) },
        from: first,
        to: after,
    };
}

function inSentence(
    text: string,
    done: number,
    colon: number,
    after: number,
    line: number,
    evidence: Evidence,
): Cited {
    const file = evidence.fileBefore(text.slice(Math.max(done, colon - MAX_PATH), colon));
    const part = file === null ? null : evidence.line(file, line);
    if (!part) return null;
    const from = colon - file!.length;
    const isCode = from > done && text[from - 1] === "`" && text[after] === "`";
    return isCode ? { part, from: from - 1, to: after + 1 } : { part, from, to: after };
}

class Evidence {
    readonly #steps: { step: Quote; number: number }[];
    readonly #shown: Shown;
    readonly #files: string[];
    readonly #exists: (path: string) => boolean;

    constructor(steps: Quote[], shown: Shown, exists: (path: string) => boolean) {
        this.#exists = exists;
        this.#steps = steps.map((step, index) => ({ step, number: index + 1 }));
        this.#shown = shown;
        this.#files = [...new Set([...steps.map(({ file }) => file), ...shown.keys()])].sort(
            (a, b) => b.length - a.length,
        );
    }

    step(number: number): AnswerPart | null {
        const step = this.#steps[number - 1]?.step;
        return step
            ? {
                  file: step.file,
                  line: step.line,
                  side: step.side,
                  step: number,
              }
            : null;
    }

    line(path: string, line: number): AnswerPart | null {
        const file = path.replace(/^\.?\//, "");
        const stepOn = (side: Quote["side"]): AnswerPart | null => {
            const inFile = this.#steps.filter(
                ({ step }) => step.file === file && step.side === side,
            );
            const found =
                inFile.find(({ step }) => step.line === line) ??
                inFile.find(
                    ({ step: { first = Infinity, last = 0 } }) => first <= line && line <= last,
                );
            return found ? { file, line, side, step: found.number } : null;
        };
        const wasShown = this.#shown.get(file)?.has(line);
        return (
            stepOn("RIGHT") ??
            (wasShown ? { file, line, side: "RIGHT", step: null } : null) ??
            stepOn("LEFT")
        );
    }

    couldBePath(words: string, file: string): boolean {
        if (/[\\/]/.test(words)) return true;
        const starts = [...words.matchAll(/(?<!\S)\S/g)].map(({ index }) => index);
        return starts.some((start) => this.#exists(words.slice(start) + file));
    }

    fileBefore(text: string): string | null {
        for (const file of this.#files) {
            if (!text.endsWith(file)) continue;
            const before = text.slice(0, -file.length);
            const [prefix] = /(?<![^\s`,;()"'[])(?:\.?\/)?$/.exec(before) ?? [];
            if (prefix !== undefined) return prefix + file;
        }
        return null;
    }
}

const plain = (text: string) =>
    text
        .replace(/\*\*(?=\S)([^*\n]+)\*\*/g, "$1")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

const shorten = (text: string, max: number) =>
    text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
