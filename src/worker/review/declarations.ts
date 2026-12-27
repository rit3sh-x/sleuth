const KEYWORD =
    /^\s*(?:export\s+)?(?:default\s+)?(?:(?:pub|public|private|protected|internal|static|abstract|async|override|final|open|suspend)\s+)*(?:function\*?|class|interface|type|enum|struct|trait|object|def|func|fun|fn)\s+(?:\([^)]{0,80}\)\s*)?(\w+)/;
const VALUE =
    /^(\s*)(?:export\s+)?(?:const|let|var)\s+(\w+)\s*(?::[^=]{0,200})?=\s*(async\b|function\b|\(|\w+\s*=>)?/;
const METHOD =
    /^\s+(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*[*#]?(\w+)\s*(?:<[^>]{0,80}>)?\([^;]{0,300}$/;
const NOT_METHODS = new Set([
    "if",
    "for",
    "while",
    "switch",
    "catch",
    "function",
    "return",
    "await",
    "super",
    "with",
    "else",
    "do",
    "new",
    "throw",
    "typeof",
]);
const TOP_LEVEL =
    /^(?:export|async|function|class|const|let|var|interface|type|enum|def|@\w|abstract|\/\*\*)/;

function declaredName(line: string): string | undefined {
    if (line.length > 400) return;
    const keyword = KEYWORD.exec(line);
    if (keyword) return keyword[1];
    const value = VALUE.exec(line);
    if (value) {
        const isFunction = value[3] && (value[3] !== "(" || line.includes("=>"));
        return value[1] === "" || isFunction ? value[2] : undefined;
    }
    const method = METHOD.exec(line);
    if (method && /\{\s*$/.test(line) && !NOT_METHODS.has(method[1]!)) return method[1];
}

const indentation = (line: string) => /^\s*/.exec(line)![0].length;
const MAX_LINES_UP = 400;

export function declarationsAround(text: string, lines: Iterable<number>): Set<string> {
    const all = text.split("\n");
    const names = new Set<string>();
    const seen = new Set<string>();
    for (const number of lines) {
        let index = Math.min(number, all.length) - 1;
        const own = declaredName(all[index] ?? "");
        if (own) names.add(own);
        let inside = indentation(all[index] ?? "");
        for (const end = Math.max(0, index - MAX_LINES_UP); inside > 0 && --index >= end;) {
            const line = all[index]!;
            if (!line.trim() || indentation(line) >= inside) continue;
            inside = indentation(line);
            const place = `${index}`;
            if (seen.has(place)) break;
            seen.add(place);
            const name = declaredName(line);
            if (name) names.add(name);
        }
    }
    return names;
}

export function definitionsOf(text: string, names: string[]): string {
    const lines = text.split("\n");
    const starts = lines.flatMap((line, index) => (TOP_LEVEL.test(line) ? index : []));
    const wanted = new Set(names);
    return starts
        .flatMap((start, index) => {
            const name = declaredName(lines[start]!);
            if (!name || !wanted.has(name)) return [];
            return numbered(lines.slice(start, starts[index + 1] ?? lines.length), start + 1);
        })
        .join("\n");
}

export const numbered = (lines: string[], first = 1): string =>
    lines.map((line, index) => `${first + index}| ${line}`).join("\n");

export const numberedFile = (text: string): string => numbered(text.replace(/\n$/, "").split("\n"));
