import { linesWith } from "./context.ts";
import { join } from "./imports.ts";
import type { ToolCall } from "./model.ts";
import type { ReviewedCode } from "./reviewed-code.ts";

const MAX_LINES = 150;
const MAX_MATCHES = 30;
const MAX_MATCH_LENGTH = 200;
const MAX_LISTED = 300;
const MAX_ANSWER_LENGTH = 12_000;

export type Answer = {
    text: string;
    lines: { file: string; line: number; at: number }[];
};

export function answer(code: ReviewedCode, call: ToolCall): Answer {
    const given = argumentsOf(call);
    if (!given) return says("Arguments were not valid JSON");
    const looked = look(code, call.function.name, given);
    if (looked.text.length <= MAX_ANSWER_LENGTH) return looked;
    const { text, lines } = shorten(looked, MAX_ANSWER_LENGTH);
    return { text: `${text}\n(The rest is left out.)`, lines };
}

export const shorten = ({ text, lines }: Answer, length: number): Answer => ({
    text: text.slice(0, length),
    lines: lines.filter(({ at }) => at < length || (at === length && (text[at] ?? "\n") === "\n")),
});

const says = (text: string): Answer => ({ text, lines: [] });

function shows(
    found: { file: string; line: number; place: string; code: string }[],
    remarks: string[],
): Answer {
    const lines: Answer["lines"] = [];
    let text = "";
    for (const { file, line, place, code } of found) {
        text += `${text && "\n"}${place}| `;
        lines.push({ file, line, at: text.length });
        text += code;
    }
    return { text: [...(text ? [text] : []), ...remarks].join("\n"), lines };
}

function look(code: ReviewedCode, name: string, given: Record<string, unknown>): Answer {
    switch (name) {
        case "read_file":
            return readFile(code, given);
        case "list_dir":
            return says(listFolder(code, given.path));
        case "search_code":
            return searchCode(code, given.text);
        default:
            return says("There is no such tool");
    }
}

export const filesToRead = (calls: ToolCall[]): string[] =>
    calls.flatMap((call) =>
        call.function.name === "read_file" ? (inRepository(argumentsOf(call)?.path) ?? []) : [],
    );

function argumentsOf({ function: { arguments: json } }: ToolCall): Record<string, unknown> | null {
    try {
        const given: unknown = JSON.parse(json);
        return typeof given === "object" ? (given as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}

const inRepository = (path: unknown): string | null =>
    typeof path === "string" ? join("", path) : null;

function readFile(code: ReviewedCode, given: Record<string, unknown>): Answer {
    const path = inRepository(given.path);
    if (!path || !code.has(path)) return says("There is no such file at the reviewed commit");
    const text = code.text(path);
    if (text === undefined) {
        const reason = code.skipReason(path);
        return says(reason ? `Not shown: this file is ${reason}` : "This file can't be read");
    }
    const lines = text.replace(/\n$/, "").split("\n");
    const start = Math.max(1, numberIn(given.start) || 1);
    const last = numberIn(given.end) || Infinity;
    const end = Math.min(last, start + MAX_LINES - 1, lines.length);
    if (end < start) return says(`No lines in that range. The file has ${lines.length} lines.`);
    const left = lines.length - end;
    const shown = lines.slice(start - 1, end).map((code, index) => {
        const line = start + index;
        return { file: path, line, place: String(line), code };
    });
    return shows(shown, left > 0 ? [`(${left} more lines)`] : []);
}

const numberIn = (value: unknown): number =>
    typeof value === "number" || typeof value === "string" ? Math.trunc(Number(value)) : NaN;

function listFolder(code: ReviewedCode, given: unknown): string {
    const folder = inRepository(given);
    if (folder === null) return "There is no such directory at the reviewed commit";
    const inside = code.paths().filter((path) => !folder || path.startsWith(`${folder}/`));
    if (inside.length === 0) return "There is no such directory at the reviewed commit";
    const left = inside.length - MAX_LISTED;
    return inside.slice(0, MAX_LISTED).join("\n") + (left > 0 ? `\nand ${left} more files` : "");
}

function searchCode(code: ReviewedCode, given: unknown): Answer {
    if (typeof given !== "string" || !given.trim()) return says("text is required");
    if (given.includes("\n")) return says("Search for text on a single line");
    const pattern = new RegExp(given.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&"), "g");
    const found: { file: string; line: number; place: string; code: string }[] = [];
    for (const { path, text } of code.searched()) {
        if (found.length > MAX_MATCHES) break;
        for (const { line, number } of linesWith(text, pattern)) {
            const code = line.trim().slice(0, MAX_MATCH_LENGTH);
            found.push({ file: path, line: number, place: `${path}:${number}`, code });
            if (found.length > MAX_MATCHES) break;
        }
    }
    const { searched, all } = code.coverage();
    return shows(found.slice(0, MAX_MATCHES), [
        ...(found.length > 0 ? [] : ["No matches"]),
        ...(found.length > MAX_MATCHES
            ? ["(There are more. Search for something more specific.)"]
            : []),
        ...(searched < all
            ? [`(Searched ${searched} of ${all} files, those nearest to the change.)`]
            : []),
    ]);
}
