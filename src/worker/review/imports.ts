import { resolvePath } from "@/worker/lib/repository-path.ts";

type Import = { path: string; names: string[] };

const JS = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/;
const JS_IMPORTS = [
    {
        from: /\bfrom\s*["']([^"'\n]+)["']/g,
        start: /\b(?:import|export)\b/,
        names: /^[\w*{}\s,$]*$/,
    },
    {
        from: /=\s*(?:await\s+)?(?:require|import)\(\s*["']([^"'\n]+)["']/g,
        start: /\b(?:const|let|var)\b/,
        names: /^[\w{}\s,:$]*$/,
    },
];
const JS_ENDINGS = [
    "",
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".mts",
    ".cts",
    ".mjs",
    ".cjs",
    ".vue",
    ".svelte",
];
const PY_IMPORT = /^[ \t]*from[ \t]+([.\w]+)[ \t]+import[ \t]+(\([^()]*\)|[^\n#]+)/gm;

export function importsOf(
    path: string,
    text: string,
    repository: { has(path: string): boolean },
): Import[] {
    const found = new Map<string, Set<string>>();
    const add = (target: string | undefined, names: string) => {
        if (!target || target === path) return;
        const known = found.get(target) ?? new Set();
        for (const [name] of names.matchAll(/[\w$]+/g)) known.add(name);
        found.set(target, known);
    };
    if (JS.test(path)) {
        for (const { from, names } of jsImports(text)) {
            add(
                jsCandidates(path, from).find((each) => repository.has(each)),
                names,
            );
        }
    } else if (path.endsWith(".py")) {
        for (const [, from, names] of text.matchAll(PY_IMPORT)) {
            add(
                pyCandidates(path, from!).find((each) => repository.has(each)),
                names!,
            );
        }
    }
    return [...found].map(([path, names]) => ({ path, names: [...names] }));
}

function* jsImports(text: string): Generator<{ from: string; names: string }> {
    for (const { from, start, names: allowed } of JS_IMPORTS) {
        let end = 0;
        for (const match of text.matchAll(from)) {
            const before = text.slice(end, match.index).split(start);
            end = match.index + match[0].length;
            const names = before.at(-1)!;
            if (before.length > 1 && allowed.test(names)) {
                yield { from: match[1]!, names: names.replace(/^\s*type\s+(?=\S)/, "") };
            }
        }
    }
}

function jsCandidates(path: string, from: string): string[] {
    let bases: (string | null)[];
    if (from.startsWith(".")) bases = [join(folder(path), from)];
    else if (/^[@~#]\//.test(from)) {
        const root = /^(.*?)(?:src|app)\//.exec(path)?.[1] ?? "";
        bases = ["src/", "app/", ""].map((source) => join(root + source, from.slice(2)));
    } else return [];
    return bases.flatMap((base) => {
        if (!base) return [];
        const plain = base.replace(/\.([cm]?)jsx?$/, "");
        return [
            ...JS_ENDINGS.map((ending) => base + ending),
            ...(plain === base ? [] : JS_ENDINGS.map((ending) => plain + ending)),
            ...JS_ENDINGS.slice(1).map((ending) => `${base}/index${ending}`),
        ];
    });
}

function pyCandidates(path: string, from: string): string[] {
    const [, dots, module] = /^(\.*)(.*)$/.exec(from)!;
    const inside = module!.replaceAll(".", "/");
    const up = "../".repeat(Math.max(0, dots!.length - 1));
    const roots = dots
        ? [join(folder(path), up || ".")]
        : folder(path)
              .split("/")
              .map((_, index, parts) => parts.slice(0, index).join("/"));
    return roots.flatMap((root) => {
        if (root === null) return [];
        const base = [root, inside].filter(Boolean).join("/");
        return [`${base}.py`, `${base}/__init__.py`];
    });
}

const folder = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);

export const join = (from: string, to: string): string | null =>
    resolvePath(`${from}/${to}`)?.join("/") ?? null;
