import type { ReactNode } from "react";
import type { FinishedReview, Review } from "@/shared/api.ts";
import { BrandWithLink } from "@/web/components/brand.tsx";
import { Icon } from "@/web/components/icon.tsx";
import { countAlerted, DependencyAlerts } from "./dependencies.tsx";
import { shortSha } from "./finding.tsx";
import { aboutNewer } from "./review-message.tsx";
import { countFindings, describe, isSameChange } from "./review-state.tsx";

type BarProps = {
    review: Review;
    results: FinishedReview | null;
    live: boolean;
};

export function ReviewBar({ review, results, live }: BarProps) {
    const { repository, number, title, url, latest, newerCheck } = review;
    const { headSha } = results ?? latest;
    const checked = results && (newerThan(results, newerCheck) ?? results.details);
    return (
        <header className="top">
            <BrandWithLink />
            <div className="about">
                <h1>{title}</h1>
                <p>
                    <a href={url}>
                        {repository.owner}/{repository.name} #{number}
                    </a>{" "}
                    at {shortSha(headSha)}
                </p>
            </div>
            <div className="results">
                <div className="standing">
                    <Standing latest={latest} results={results} />
                    <span role="status" className="connection">
                        {!live && "Not live. Trying to reconnect…"}
                    </span>
                </div>
                <DependencyAlerts count={countAlerted(checked?.dependencies ?? null)} />
            </div>
        </header>
    );
}

function Standing({
    latest,
    results,
}: {
    latest: Review["latest"];
    results: FinishedReview | null;
}) {
    if (results && isSameChange(results, latest)) {
        return <span className="state">{resultWord(results)}</span>;
    }
    const { icon, word } = results
        ? {
              icon: "ended" as const,
              word: hasNewBase(results, latest) ? "Old base branch" : "Older commit",
          }
        : describe(latest);
    return (
        <span className={icon === "stop" ? "state failed" : "state"}>
            {icon && <Icon name={icon} />}
            {word}
        </span>
    );
}

const hasNewBase = (shown: FinishedReview, latest: Review["latest"]) =>
    shown.headSha === latest.headSha;

type OlderProps = {
    shown: FinishedReview;
    isShown: boolean;
    latest: Review["latest"];
    next: FinishedReview | null;
    children: ReactNode;
};

export function OlderResults({ shown, isShown, latest, next, children }: OlderProps) {
    const isNewBase = hasNewBase(shown, latest);
    const commit = shortSha(shown.headSha);
    const newer = shortSha(latest.headSha);
    return (
        <div className="banner">
            <p>
                <strong>
                    {isNewBase ? "The base branch was changed." : "A newer commit was pushed."}
                </strong>{" "}
                {isShown ? "These" : "The last"} results{" "}
                {isNewBase ? (
                    <>
                        compare {commit} with {shown.base}, not with {latest.base}.
                    </>
                ) : (
                    <>are for {commit}.</>
                )}{" "}
                {next && isSameChange(next, latest) ? (
                    <>The review of {newer} has finished.</>
                ) : (
                    isShown && aboutNewer(latest, newer)
                )}{" "}
                {children}
            </p>
        </div>
    );
}

export function resultWord({ kind, details }: FinishedReview): string {
    if (kind === "dependency check") return "Dependency check only";
    return details ? countFindings(details.findings.length, details.files.read) : "Reviewed";
}

export const newerThan = (shown: FinishedReview, lastCheck: Review["newerCheck"]) =>
    lastCheck && isSameChange(lastCheck, shown) ? null : lastCheck;
