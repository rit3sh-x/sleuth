import { lockfileKind } from "@/worker/dependencies/lockfiles.ts";
import { fileName } from "@/worker/dependencies/registry-settings.ts";

export type FileSkipReason = "lockfile" | "generated" | "minified" | "vendored" | "binary";

const VENDORED = /(?:^|\/)(?:node_modules|bower_components|vendor|third[_-]party|\.yarn)\//i;
const GENERATED =
    /(?:^|\/)(?:dist|generated|__generated__|__snapshots__)\/|\.(?:generated|gen|g|designer)\.\w+$|\.(?:map|snap)$|\.pb\.\w+$|_pb2?(?:_grpc)?\.\w+$/i;
const MINIFIED = /[.-]min\.\w+$/i;
const BINARY =
    /\.(?:png|jpe?g|gif|webp|avif|ico|icns|bmp|tiff?|psd|pdf|zip|gz|tgz|bz2|xz|zst|7z|rar|jar|war|class|exe|dll|so|dylib|a|o|obj|wasm|bin|dat|db|sqlite3?|woff2?|ttf|otf|eot|mp[34]|m4[av]|mov|avi|webm|ogg|wav|flac|pyc|node|keystore|p12)$/i;

export function skipReason(path: string, attributes?: Attributes): FileSkipReason | undefined {
    if (lockfileKind(path)) return "lockfile";
    const marked = attributes?.of(path) ?? {};
    if (marked.vendored ?? VENDORED.test(path)) return "vendored";
    if (MINIFIED.test(path)) return "minified";
    if (marked.generated ?? GENERATED.test(path)) return "generated";
    if (BINARY.test(path)) return "binary";
}

const LONG = { now: /^[+ ].{1000}/gm, changed: /^[+-].{1000}/gm };
const MAX_SAMPLE = 20_000;
const GENERATED_MARK = /@generated\b|\bcode generated\b.*\bdo not edit\b/i;

export function skipReasonIn(patch: string): FileSkipReason | undefined {
    if (/^@@ -\d+(?:,\d+)? \+[01][, ]/.test(patch)) {
        const top = patch.slice(0, 2_000).split("\n").slice(1, 12);
        if (top.some((line) => /^[+ ]/.test(line) && GENERATED_MARK.test(line))) return "generated";
    }
    if (isMinified(patch.slice(0, MAX_SAMPLE)) && isMinified(patch)) return "minified";
}

function isMinified(patch: string): boolean {
    const isMostly = (long: RegExp, all: RegExp) => {
        const count = patch.match(long)?.length ?? 0;
        return count > 0 && count * 2 >= patch.match(all)!.length;
    };
    return isMostly(LONG.now, /^[+ ]/gm) && isMostly(LONG.changed, /^[+-]/gm);
}

export const ATTRIBUTES_FILE = ".gitattributes";
const MAX_RULES = 100;

type Mark = "generated" | "vendored";
type Rule = { folder: string; pattern: string; mark: Mark; on: boolean };

export class Attributes {
    readonly #rules: Rule[] = [];

    constructor(files: { path: string; text: string }[]) {
        const depth = (path: string) => path.split("/").length;
        for (const { path, text } of files.toSorted((a, b) => depth(a.path) - depth(b.path))) {
            const folder = path.slice(0, -ATTRIBUTES_FILE.length);
            for (const line of text.split("\n")) {
                const [pattern, ...attributes] = line.trim().split(/\s+/);
                if (!pattern || pattern.startsWith("#")) continue;
                for (const attribute of attributes) {
                    const [, off, mark, value] =
                        /^(-|!)?linguist-(generated|vendored)(?:=(\w+))?$/.exec(attribute) ?? [];
                    if (!mark || this.#rules.length >= MAX_RULES) continue;
                    this.#rules.push({
                        folder,
                        pattern,
                        mark: mark as Mark,
                        on: !off && value !== "false",
                    });
                }
            }
        }
    }

    of(path: string): { [mark in Mark]?: boolean } {
        const marks: { [mark in Mark]?: boolean } = {};
        for (const { folder, pattern, mark, on } of this.#rules) {
            if (path.startsWith(folder) && matches(pattern, path.slice(folder.length)))
                marks[mark] = on;
        }
        return marks;
    }
}

function matches(pattern: string, path: string): boolean {
    if (!pattern.includes("/"))
        return wildcard([...pattern], [...fileName(path)], "*", sameCharacter);
    const parts = pattern.replace(/^\//, "").split("/");
    return wildcard(parts, path.split("/"), "**", (part, folder) =>
        wildcard([...part], [...folder], "*", sameCharacter),
    );
}

const sameCharacter = (wanted: string, found: string) => wanted === "?" || wanted === found;

function wildcard<T>(pattern: T[], items: T[], any: T, same: (wanted: T, found: T) => boolean) {
    let at = 0;
    let star = -1;
    let resume = 0;
    for (let index = 0; index < items.length;) {
        if (pattern[at] === any) {
            star = at++;
            resume = index;
        } else if (at < pattern.length && same(pattern[at]!, items[index]!)) {
            at++;
            index++;
        } else if (star >= 0) {
            at = star + 1;
            index = ++resume;
        } else return false;
    }
    while (pattern[at] === any) at++;
    return at === pattern.length;
}
