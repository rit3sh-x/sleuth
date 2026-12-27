import type {
    EvidenceStep,
    FinishedReview,
    ListedReview,
    RunKind,
    ShownDependencies,
    ShownFinding,
} from "@/shared/api.ts";
import type { DependencyCheck } from "@/worker/dependencies/check.ts";
import { alertText, LOCKFILE_REASONS, PACKAGE_REASONS } from "@/worker/dependencies/text.ts";
import type { PullRequestRef } from "@/worker/github/github-client.ts";
import { commentUrl, reviewUrl } from "@/worker/github/github-links.ts";
import { visible } from "@/worker/lib/visible.ts";
import type { Finding, Quote } from "./findings.ts";
import { countFiles, type ReviewedFile } from "./review-text.ts";
import type { EarlierFinding, FoundFinding, ReviewResult } from "./tracking.ts";

export { visible };

export type HowRead = {
    mergeBaseSha: string;
    read: number;
    skipped: number;
    unchanged?: number;
    formerNames: Record<string, string>;
};

export function howRead(
    { mergeBaseSha, files }: { mergeBaseSha: string; files: ReviewedFile[] },
    { found }: ReviewResult,
    kind: RunKind,
): HowRead {
    const quoted = new Set(
        found.flatMap(({ cause, path }) => [cause, ...path].map(({ file }) => file)),
    );
    return {
        mergeBaseSha,
        ...countFiles(kind === "review" ? files : []),
        formerNames: Object.fromEntries(
            files.flatMap(({ path, previousPath }) =>
                previousPath && quoted.has(path) ? [[path, previousPath]] : [],
            ),
        ),
    };
}

export type StoredReview = {
    headSha: string;
    base?: string;
    reviewId?: number | undefined;
    findings: ReviewResult | undefined;
    dependencies: DependencyCheck | undefined;
    read: HowRead | undefined;
};

export function finishedReview(
    ref: PullRequestRef,
    run: { kind: RunKind; findingCount?: number } & StoredReview & { reviewId: number },
    earlier: (runId: string) => StoredReview | undefined,
): FinishedReview {
    const { kind, headSha, base, reviewId, findingCount, findings, dependencies, read } = run;
    const review = { kind, headSha, base: shownBranch(base), url: reviewUrl(ref, reviewId) };
    if (!read || (!findings && findingCount)) return { ...review, details: null };
    const { found = [], notFound = [], compared = true } = findings ?? {};
    return {
        ...review,
        details: {
            findings: found.map((finding) => shownFinding(ref, finding, run)),
            notFound: notFound.map((finding) => {
                const source = earlier(finding.runId);
                const original = source?.findings?.found.find(({ id }) => id === finding.id);
                return shownFinding(
                    ref,
                    { ...finding, ...original },
                    source ?? { headSha, read: undefined },
                );
            }),
            compared,
            dependencies: dependencies ? shownDependencies(dependencies) : null,
            files: { read: read.read, skipped: read.skipped, unchanged: read.unchanged ?? 0 },
        },
    };
}

export const shownBranch = (name: string | undefined) =>
    name === undefined ? null : visible(name);

const isSame = (a: Quote, b: Quote) => a.file === b.file && a.line === b.line && a.side === b.side;

export const evidenceTrail = ({
    cause,
    path,
}: Pick<Finding, "cause" | "path">): (Quote & { shows: string | null })[] =>
    path[0] && isSame(path[0], cause) ? path : [{ ...cause, shows: null }, ...path];

function shownFinding(
    ref: PullRequestRef,
    finding: FoundFinding | (EarlierFinding & Partial<Finding>),
    source: Pick<StoredReview, "headSha" | "reviewId" | "read">,
): ShownFinding {
    const { id, severity, title, trigger, actual, expected, assumes, cause, path = [] } = finding;
    const trail = evidenceTrail({ cause, path });
    const [comment] = finding.comments;
    return {
        id,
        reviewId: source.reviewId ?? null,
        headSha: source.headSha,
        title: visible(title),
        severity,
        trigger: visible(trigger),
        actual: visible(actual),
        expected: visible(expected),
        assumes: assumes ? visible(assumes) : null,
        foundBefore: "foundBefore" in finding && Boolean(finding.foundBefore),
        commentUrl: comment ? commentUrl(ref, comment) : null,
        steps: trail.map(({ shows, ...quote }): EvidenceStep => ({
            file: visible(quote.file),
            line: quote.line,
            change: quote.side === "LEFT" ? "removed" : isSame(quote, cause) ? "added" : null,
            quote: visible(quote.quote),
            shows: shows && visible(shows),
            url: codeUrl(ref, quote, source),
        })),
    };
}

export const summaryOf = ({
    packages,
    lockfiles,
    unlisted,
    linksUnknown,
}: DependencyCheck): ListedReview["dependencies"] => ({
    alerts: packages.filter(({ result }) => result.status === "checked" && result.alerts.length > 0)
        .length,
    allChecked:
        !linksUnknown &&
        lockfiles.length === 0 &&
        unlisted === 0 &&
        packages.every(({ result }) => result.status === "checked"),
});

export const shownDependencies = ({
    packages,
    lockfiles,
    unlisted,
    linksUnknown,
}: DependencyCheck): ShownDependencies => ({
    packages: packages.map(({ name, version, sameVersion, result }) => ({
        name: name && visible(name),
        version: version && visible(version),
        sameVersion,
        alerts:
            result.status === "checked"
                ? result.alerts.map(({ type, severity }) => ({
                      text: visible(alertText(type) ?? type),
                      severity: visible(severity),
                  }))
                : [],
        notChecked: result.status === "checked" ? null : PACKAGE_REASONS[result.reason],
    })),
    lockfiles: lockfiles.map(({ path, reason }) => ({
        path: visible(path),
        notChecked: LOCKFILE_REASONS[reason],
    })),
    unlisted,
    ...(linksUnknown && { linksUnknown }),
});

export function codeUrl(
    { repository }: PullRequestRef,
    { file, line, side }: Quote,
    { headSha, read }: Pick<StoredReview, "headSha" | "read">,
): string | null {
    const isRemoved = side === "LEFT";
    const commit = isRemoved ? read?.mergeBaseSha : headSha;
    const former = read && Object.hasOwn(read.formerNames, file) ? read.formerNames[file]! : file;
    const segments = (isRemoved ? former : file).split("/");
    const isPlain = segments.every((segment) => !["", ".", ".."].includes(segment));
    if (!commit || !/^[0-9a-f]{40,64}$/.test(commit) || !isPlain || !Number.isSafeInteger(line)) {
        return null;
    }
    const names = [repository.owner, repository.name, "blob", commit, ...segments];
    return `https://github.com/${names.map(encodeURIComponent).join("/")}?plain=1#L${line}`;
}
