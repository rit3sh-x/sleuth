import { type Finding, mostSevereFirst } from "./findings.ts";

export type PostedComment = {
    reviewId: number;
    commentId: number | null;
};

export type MergedFinding = Finding & { merged: Finding[] };

export type FoundFinding = MergedFinding & {
    foundBefore: boolean;
    comments: PostedComment[];
    absorbed?: string[];
};

export type EarlierFinding = Pick<
    Finding,
    "id" | "title" | "severity" | "cause" | "trigger" | "actual" | "expected"
> & {
    comments: PostedComment[];
    runId: string;
    sameAs?: string;
};

export type ReviewResult = {
    found: FoundFinding[];
    notFound: EarlierFinding[];
    compared: boolean;
};

export const NOTHING_FOUND: ReviewResult = { found: [], notFound: [], compared: true };

const MAX_COMMENTS = 10;
const MAX_EARLIER = 100;

export function mergeGroups(findings: Finding[], groups: number[][]): MergedFinding[] | null {
    const numbers = groups.flat();
    if (new Set(numbers).size < numbers.length || !numbers.every((n) => findings[n - 1]))
        return null;
    const alone = findings.flatMap((_, index) =>
        numbers.includes(index + 1) ? [] : [[index + 1]],
    );
    const merged = [...groups.filter(({ length }) => length > 0), ...alone].map((group) => {
        const all = group.map((number) => findings[number - 1]!);
        const [kept, ...merged] = all;
        return { ...kept!, severity: mostSevereFirst(all)[0]!.severity, merged };
    });
    return mostSevereFirst(merged);
}

export type Match = { finding: number; earlier: number };

export function linkEarlier(
    findings: MergedFinding[],
    earlier: EarlierFinding[],
    matches: Match[],
): ReviewResult | null {
    const claims = new Map<EarlierFinding, MergedFinding>();
    for (const match of matches) {
        const [finding, original] = [findings[match.finding - 1], earlier[match.earlier - 1]];
        if (!finding || !original) return null;
        if (!claims.has(original)) claims.set(original, finding);
    }
    const bugOf = ({ id, sameAs }: EarlierFinding) => sameAs ?? id;
    const claimed = [...claims];
    for (const original of earlier) {
        const [, finding] = claimed.find(([other]) => bugOf(other) === bugOf(original)) ?? [];
        if (finding && !claims.has(original)) claims.set(original, finding);
    }
    const found = findings.map((finding): FoundFinding => {
        const originals = earlier.filter((original) => claims.get(original) === finding);
        const original = originals.find(({ comments }) => comments.length > 0) ?? originals[0];
        return {
            ...finding,
            id: original?.id ?? finding.id,
            foundBefore: original !== undefined,
            comments: originals.flatMap(({ comments }) => comments.slice(0, 1)),
            absorbed: originals.flatMap(({ id }) => (id === original?.id ? [] : id)),
        };
    });
    const missing = new Map<string, EarlierFinding>();
    for (const original of earlier.filter((original) => !claims.has(original))) {
        const bug = bugOf(original);
        if (!missing.has(bug) || original.id === bug) missing.set(bug, original);
    }
    const notFound = [...missing.values()];
    return { found, notFound: mostSevereFirst(notFound), compared: true };
}

export const uncompared = (findings: MergedFinding[]): ReviewResult => ({
    ...linkEarlier(findings, [], [])!,
    compared: false,
});

export function earlierFindings(
    reviews: { runId: string; found: FoundFinding[] }[],
): EarlierFinding[] {
    const bugs = new Map<string, EarlierFinding>();
    for (const { runId, found } of reviews) {
        for (const {
            id,
            title,
            severity,
            cause,
            trigger,
            actual,
            expected,
            comments,
            absorbed,
        } of found) {
            bugs.set(id, {
                id,
                title,
                severity,
                cause,
                trigger,
                actual,
                expected,
                comments,
                runId,
            });
            for (const other of absorbed ?? []) {
                const known = bugs.get(other);
                if (known) bugs.set(other, { ...known, sameAs: id });
            }
        }
    }
    return [...bugs.values()].slice(-MAX_EARLIER);
}

export const toComment = ({ found }: ReviewResult): FoundFinding[] =>
    found.filter(({ comments }) => comments.length === 0).slice(0, MAX_COMMENTS);

export function posted(
    result: ReviewResult,
    reviewId: number,
    commentIds: Record<string, number> = {},
): ReviewResult {
    const commented = new Set(toComment(result));
    return {
        ...result,
        found: result.found.map((finding) =>
            commented.has(finding)
                ? {
                      ...finding,
                      comments: [{ reviewId, commentId: commentIds[finding.id] ?? null }],
                  }
                : finding,
        ),
    };
}
