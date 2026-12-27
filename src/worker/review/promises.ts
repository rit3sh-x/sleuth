import { changedLines } from "./diff.ts";
import { importsOf } from "./imports.ts";
import type { ReviewedCode } from "./reviewed-code.ts";

const MAX_SHOWN = 10;
const MAX_LINE_LENGTH = 200;
const JS = /\.[cm]?[jt]sx?$/;
const ASYNC =
    /\basync\s+(?:function(?:\s*\*\s*|\s+)|def\s+)([\w$]+)|\b(?:const|let|var)\s+([\w$]+)\s*=\s*async\b|\bfunction\s+([\w$]+)\s*\([^()]{0,300}\)\s*:\s*Promise</g;
const HANDLED =
    /\b(?:await|return|void|yield|function|def|new)\b|=>|\bPromise\.|\basyncio\.|^\s*(?:\/\/|\/?\*|#)/;
const CHAINED = /\.\s*(?:then|catch|finally)\s*\(/;

export function unawaitedCalls(code: ReviewedCode, paths: string[]): string {
    const found: string[] = [];
    const known = new Map<string, Set<string>>();
    const asyncIn = (path: string) => {
        if (!known.has(path)) {
            const names = [...(code.text(path) ?? "").matchAll(ASYNC)].map(
                ([, a, b, c]) => (a ?? b ?? c)!,
            );
            known.set(path, new Set(names));
        }
        return known.get(path)!;
    };
    for (const path of paths) {
        const text = code.text(path);
        if (text === undefined || !(JS.test(path) || path.endsWith(".py"))) continue;
        const origins = new Map([...asyncIn(path)].map((name) => [name, path]));
        for (const { path: imported, names } of importsOf(path, text, code)) {
            for (const name of names) if (asyncIn(imported).has(name)) origins.set(name, imported);
        }
        if (origins.size === 0) continue;
        for (const { kind, text: line, after } of changedLines(code.diff(path)!)) {
            if (kind !== "added" || line.length > MAX_LINE_LENGTH || CHAINED.test(line)) continue;
            for (const { 1: name, index } of line.matchAll(/(?<![\w$.])([\w$]+)\s*\(/g)) {
                const origin = origins.get(name!);
                if (!origin || HANDLED.test(line.slice(0, index))) continue;
                found.push(`${path}:${after}| ${line.trim()}   (${name} is async, see ${origin})`);
                break;
            }
        }
    }
    return found.slice(0, MAX_SHOWN).join("\n");
}
