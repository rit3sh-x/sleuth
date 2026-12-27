export type DiffLine = {
    kind: "added" | "removed" | "unchanged";
    text: string;
    before: number | null;
    after: number | null;
};

type Hunk = {
    text: string;
    lines: DiffLine[];
};

export type FileDiff = {
    path: string;
    status: string;
    previousPath?: string;
    hunks: Hunk[];
};

export function parsePatch(patch: string): Hunk[] {
    const hunks: Hunk[] = [];
    let before = 0;
    let after = 0;
    for (const line of patch.split("\n")) {
        const heading = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if (heading) {
            before = Number(heading[1]);
            after = Number(heading[2]);
            hunks.push({ text: line, lines: [] });
            continue;
        }
        const hunk = hunks.at(-1);
        if (!hunk) continue;
        hunk.text += `\n${line}`;
        const text = line.slice(1);
        if (line.startsWith("+"))
            hunk.lines.push({ kind: "added", text, before: null, after: after++ });
        else if (line.startsWith("-")) {
            hunk.lines.push({ kind: "removed", text, before: before++, after: null });
        } else if (line.startsWith(" ") || line === "") {
            hunk.lines.push({ kind: "unchanged", text, before: before++, after: after++ });
        }
    }
    return hunks;
}

export const diffText = ({ hunks }: FileDiff): string => hunks.map(({ text }) => text).join("\n");

export const changedLines = ({ hunks }: FileDiff): DiffLine[] =>
    hunks.flatMap(({ lines }) => lines.filter(({ kind }) => kind !== "unchanged"));

export function diffNear(diff: FileDiff, line: number, maxLength: number): string {
    const whole = diffText(diff);
    if (whole.length <= maxLength) return whole;
    const distance = ({ before, after }: DiffLine) => Math.abs((after ?? before)! - line);
    const nearest = ({ lines }: Hunk) =>
        lines.reduce((least, each) => Math.min(least, distance(each)), Infinity);
    const byDistance = diff.hunks.toSorted((a, b) => nearest(a) - nearest(b));
    const kept = new Map<Hunk, string>();
    let left = maxLength;
    for (const hunk of byDistance) {
        if (hunk.text.length > left) {
            if (kept.size === 0) kept.set(hunk, middle(hunk, nearest(hunk), distance, left));
            break;
        }
        kept.set(hunk, hunk.text);
        left -= hunk.text.length;
    }
    const shown = diff.hunks.flatMap((hunk) => kept.get(hunk) ?? []);
    return `${shown.join("\n")}\n(The rest of this diff is left out.)`;
}

function middle(
    { lines }: Hunk,
    nearest: number,
    distance: (line: DiffLine) => number,
    maxLength: number,
): string {
    const signs = { added: "+", removed: "-", unchanged: " " };
    const written = lines.map(({ kind, text }) => signs[kind] + text);
    let from = lines.findIndex((line) => distance(line) === nearest);
    let to = from;
    let length = 0;
    while (from > 0 || to < lines.length) {
        const above = from > 0 ? written[from - 1]!.length + 1 : 0;
        const below = to < lines.length ? written[to]!.length + 1 : 0;
        length += above + below;
        if (length > maxLength) break;
        if (from > 0) from--;
        if (to < lines.length) to++;
    }
    const { before, after } = lines[from]!;
    return `@@ from line ${after ?? before} @@\n${written.slice(from, to).join("\n")}`;
}
