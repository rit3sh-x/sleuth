import type { ReactNode } from "react";
import type { FinishedReview, ListedReview, SkipReason } from "@/shared/api.ts";
import type { IconName } from "@/web/components/icon.tsx";

type Description = { icon?: IconName; word: string; detail?: ReactNode };

export const command = <code>@sleuth review</code>;

export function describe({ kind, state }: Pick<ListedReview, "kind" | "state">): Description {
    const forDependencies = kind === "dependency check";
    switch (state.status) {
        case "waiting":
            if (state.for === "quota") {
                return {
                    icon: "wait",
                    word: "Quota exhausted",
                    detail: "Today’s AI quota is used up. Starts automatically when the daily quota resets.",
                };
            }
            if (state.for === "turn") {
                return {
                    icon: "wait",
                    word: "Queued",
                    detail: "Reviews that waited longer go first.",
                };
            }
            return {
                icon: "wait",
                word: "Queued",
                detail: "Starts after 2 minutes without a new commit.",
            };
        case "running":
            if (state.paused) {
                return {
                    icon: "wait",
                    word: "Quota exhausted",
                    detail: "The review is paused and continues automatically when the daily quota resets.",
                };
            }
            return { icon: "now", word: forDependencies ? "Checking dependencies" : "Reviewing" };
        case "published":
            return forDependencies ? dependenciesOnly : { word: "Reviewed" };
        case "nothing to post":
            return dependenciesOnly;
        case "outdated":
            return newerCommit;
        case "failed":
            return {
                icon: "stop",
                word: forDependencies ? "Dependency check failed" : "Review failed",
                detail:
                    state.reason === "too large" ? (
                        "This pull request is too large for the current plan."
                    ) : (
                        <>Comment {command} on it to try again.</>
                    ),
            };
        case "cancelled":
            switch (state.reason) {
                case "closed":
                    return {
                        icon: "ended",
                        word: "Cancelled",
                        detail: "The pull request was closed.",
                    };
                case "suspended":
                    return {
                        icon: "ended",
                        word: "Cancelled",
                        detail: (
                            <>
                                Sleuth was suspended on GitHub. Comment {command} on it to try
                                again.
                            </>
                        ),
                    };
                case "new commit":
                    return newerCommit;
                case "new base":
                    return {
                        icon: "ended",
                        word: "Cancelled",
                        detail: "Its base branch was changed.",
                    };
                case "replaced by a review":
                    return {
                        icon: "ended",
                        word: "Cancelled",
                        detail: "A review was asked for instead.",
                    };
                default:
                    return skipped(state.reason);
            }
        case "skipped":
            return skipped(state.reason);
    }
}

const dependenciesOnly: Description = {
    word: "Dependency check only",
    detail: "Opened by a bot, so it isn’t reviewed for bugs.",
};

const newerCommit: Description = {
    icon: "ended",
    word: "Older commit",
    detail: "A newer commit was pushed, so nothing was posted.",
};

const skipped = (reason: SkipReason): Description => ({
    icon: "ended",
    word: "Skipped",
    detail:
        reason === "fork" ? (
            "It comes from a fork. Forks are never reviewed."
        ) : (
            <>It’s a draft. Mark it as ready, or comment {command} on it.</>
        ),
});

export function countFindings(count: number, filesRead: number | null): string {
    if (count === 0) return filesRead === 0 ? "No code read" : "No actionable issues";
    return count === 1 ? "1 finding" : `${count} findings`;
}

export const isSameChange = (a: Compared, b: Compared) =>
    a.headSha === b.headSha && (a.base === b.base || a.base === null || b.base === null);
type Compared = Pick<FinishedReview, "headSha" | "base">;
