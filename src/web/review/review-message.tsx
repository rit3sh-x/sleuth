import type { ReactNode } from "react";
import type { Review, ReviewStatus, RunKind, SkipReason, Stage } from "@/shared/api.ts";
import { Icon } from "@/web/components/icon.tsx";
import { shortSha } from "./finding.tsx";
import { HowRead } from "./review-notes.tsx";
import { command } from "./review-state.tsx";

type Latest = Review["latest"];

export const STAGE_NAMES: Record<Stage, string> = {
    reading: "Read the changes",
    dependencies: "Check changed dependencies",
    analysing: "Look for possible bugs",
    proving: "Follow each one through the code and try to disprove it",
    posting: "Post to GitHub",
};

const STAGES_OF: Record<RunKind, Stage[]> = {
    review: ["reading", "dependencies", "analysing", "proving", "posting"],
    "dependency check": ["reading", "dependencies", "posting"],
};

type MessageProps = {
    url: string;
    action?: string;
    about: Pick<Latest, "kind" | "headSha" | "base">;
    files?: { read: number; skipped: number; unchanged: number } | undefined;
    hasContent?: boolean;
    children: ReactNode;
};

export function Message({
    url,
    action = "Open the pull request",
    about,
    files,
    hasContent = false,
    children,
}: MessageProps) {
    const { kind, headSha, base } = about;
    return (
        <div className="instead">
            <div className={hasContent ? undefined : "ground"}>
                <div className="message">
                    {children}
                    <a className="btn" href={url}>
                        {action}
                    </a>
                </div>
            </div>
            <aside className="run" aria-labelledby="run">
                <h2 id="run">{kind === "review" ? "This review" : "This dependency check"}</h2>
                <dl>
                    <div>
                        <dt>Commit</dt>
                        <dd>{shortSha(headSha)}</dd>
                    </div>
                    {base !== null && (
                        <div>
                            <dt>Base branch</dt>
                            <dd>
                                <code>{base}</code>
                            </dd>
                        </div>
                    )}
                </dl>
                <HowRead files={files} />
            </aside>
        </div>
    );
}

export function LatestMessage({ latest }: { latest: Pick<Latest, "kind" | "state" | "stage"> }) {
    const { kind, state, stage } = latest;
    const { title, text } = explain(kind, state);
    return (
        <>
            <h2>{title}</h2>
            {text.map((text, index) => (
                <p key={index}>{text}</p>
            ))}
            {state.status === "running" && stage && (
                <Stages kind={kind} stage={stage} paused={state.paused ?? false} />
            )}
            {state.status === "waiting" && (
                <>
                    <p>When it starts:</p>
                    <Stages kind={kind} stage={null} paused={false} />
                </>
            )}
        </>
    );
}

function Stages({ kind, stage, paused }: { kind: RunKind; stage: Stage | null; paused: boolean }) {
    const stages = STAGES_OF[kind];
    const now = stage ? stages.indexOf(stage) : -1;
    return (
        <ol className="stages">
            {stages.map((name, index) => {
                const place = index < now ? "done" : index === now ? "now" : "wait";
                return (
                    <li
                        key={name}
                        className={place}
                        aria-current={place === "now" ? "step" : undefined}
                    >
                        <span className="marker">
                            {place !== "wait" && !(place === "now" && paused) && (
                                <Icon name={place} />
                            )}
                        </span>
                        <span>
                            {STAGE_NAMES[name]}
                            {place === "done" && <span className="unseen">, done</span>}
                            {place === "now" && paused && " (paused)"}
                        </span>
                    </li>
                );
            })}
        </ol>
    );
}

type Explanation = { title: string; text: ReactNode[] };

const alsoOnGitHub = "You can close this page. Findings will also appear on GitHub.";
const tryAgain = <>Comment {command} on the pull request to try again.</>;

function explain(kind: RunKind, state: ReviewStatus): Explanation {
    const isCheck = kind === "dependency check";
    switch (state.status) {
        case "waiting":
            if (state.for === "quota") {
                return {
                    title: "Quota exhausted",
                    text: [
                        "Today’s AI quota is used up. " +
                            "This review will start automatically when the daily quota resets.",
                    ],
                };
            }
            if (state.for === "turn") {
                return {
                    title: "Waiting for its turn",
                    text: [
                        "Reviews that waited longer go first. This one starts automatically.",
                        alsoOnGitHub,
                    ],
                };
            }
            return {
                title: "Waiting for new commits to stop",
                text: [
                    `The ${isCheck ? "dependency check" : "review"} starts after 2 minutes without a new commit.`,
                    isCheck
                        ? "Its code won’t be reviewed, because a bot opened this pull request."
                        : alsoOnGitHub,
                ],
            };
        case "running":
            if (state.paused) {
                return {
                    title: "Quota exhausted",
                    text: [
                        "This review is paused and will continue automatically when the daily quota resets. " +
                            "Finished stages aren’t repeated.",
                    ],
                };
            }
            return isCheck
                ? {
                      title: "Checking dependencies",
                      text: ["The results appear here when it is done."],
                  }
                : {
                      title: "Reviewing",
                      text: [
                          "Findings appear here together, once each one has been proved.",
                          alsoOnGitHub,
                      ],
                  };
        case "published":
            return isCheck
                ? dependenciesOnly
                : { title: "Reviewed", text: ["The review is on GitHub."] };
        case "nothing to post":
            return {
                ...dependenciesOnly,
                text: [
                    "No lockfile adds or changes a package, so there was nothing to check.",
                    ...dependenciesOnly.text,
                ],
            };
        case "outdated":
            return replaced;
        case "failed":
            if (state.reason === "too large") {
                return {
                    title: "Review failed: too large",
                    text: [
                        "This pull request is too large for the current plan, so nothing was posted.",
                        "Trying again won’t help. Splitting it into smaller pull requests will.",
                    ],
                };
            }
            return {
                title: isCheck ? "Dependency check failed" : "Review failed",
                text: ["Something went wrong before it finished, so nothing was posted.", tryAgain],
            };
        case "cancelled":
            switch (state.reason) {
                case "closed":
                    return {
                        title: "Cancelled: the pull request was closed",
                        text: [
                            "Closed pull requests aren’t reviewed. Reopen it to start a review.",
                        ],
                    };
                case "suspended":
                    return {
                        title: "Cancelled: Sleuth was suspended",
                        text: [
                            "It was suspended on GitHub while the review was waiting or running.",
                            tryAgain,
                        ],
                    };
                case "new commit":
                    return replaced;
                case "new base":
                    return {
                        title: "The base branch was changed",
                        text: [
                            "That can change what the pull request does, so it gets another review. Nothing was posted.",
                        ],
                    };
                case "replaced by a review":
                    return { title: "Cancelled", text: ["A review was asked for instead."] };
                default:
                    return skipped[state.reason];
            }
        case "skipped":
            return skipped[state.reason];
    }
}

const dependenciesOnly: Explanation = {
    title: "Only the dependencies were checked",
    text: [
        <>
            A bot opened this pull request, so its code wasn’t reviewed for bugs. Comment {command}{" "}
            on it to have it reviewed.
        </>,
    ],
};

const replaced: Explanation = {
    title: "A newer commit was pushed",
    text: [
        "This one was left alone, and nothing was posted. The newer commit gets its own review.",
    ],
};

const skipped: Record<SkipReason, Explanation> = {
    draft: {
        title: "Skipped: this is a draft",
        text: [
            <>
                Drafts aren’t reviewed. Mark the pull request as ready for review, or comment{" "}
                {command} on it to review it now.
            </>,
        ],
    },
    fork: {
        title: "Skipped: this comes from a fork",
        text: ["Pull requests from forks are never reviewed."],
    },
};

export function aboutNewer({ kind, state }: Latest, commit: ReactNode): ReactNode {
    const run = kind === "review" ? "review" : "dependency check";
    switch (state.status) {
        case "waiting":
            return state.for === "quota" ? (
                <>
                    The {run} of {commit} waits for tomorrow’s AI quota.
                </>
            ) : (
                <>
                    The {run} of {commit} hasn’t started yet.
                </>
            );
        case "running":
            return state.paused ? (
                <>
                    The {run} of {commit} is paused until tomorrow’s AI quota.
                </>
            ) : (
                <>
                    The {run} of {commit} is running.
                </>
            );
        case "failed":
            return (
                <>
                    The {run} of {commit} failed.
                </>
            );
        case "cancelled":
            return (
                <>
                    The {run} of {commit} was cancelled.
                </>
            );
        case "skipped":
            return <>{commit} wasn’t reviewed.</>;
        case "outdated":
            return (
                <>
                    {commit} was replaced before its {run} finished.
                </>
            );
        case "published":
        case "nothing to post":
            return <>Only the dependencies of {commit} were checked.</>;
    }
}
