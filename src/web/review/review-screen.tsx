import { getRouteApi } from "@tanstack/react-router";
import { useRef, useState } from "react";
import type { FinishedReview, Review } from "@/shared/api.ts";
import { Alone, ReviewNotOpened } from "@/web/components/alone.tsx";
import { BrandWithLink } from "@/web/components/brand.tsx";
import { useTitle } from "@/web/lib/use-title.ts";
import { AskingAbout } from "@/web/questions/asking.tsx";
import { SignInScreen } from "@/web/sign-in/sign-in.tsx";
import { Dependencies } from "./dependencies.tsx";
import { FindingPanes, NOT_IN_REVIEW } from "./finding-panes.tsx";
import { newerThan, OlderResults, resultWord, ReviewBar } from "./review-bar.tsx";
import { LatestMessage, Message, STAGE_NAMES } from "./review-message.tsx";
import { NothingFound } from "./review-notes.tsx";
import { describe, isSameChange } from "./review-state.tsx";
import { useReview } from "./use-review.ts";

const page = getRouteApi("/reviews/$repositoryId/$number");

export function ReviewScreen({ path }: { path: string }) {
    const { access, review, live, unreachable, questions, reload } = useReview(path);
    if (access === "signed out") return <SignInScreen />;
    if (review) {
        return (
            <AskingAbout review={`/api/reviews/${path}`} version={questions} lostAccess={reload}>
                <Loaded review={review} live={live} />
            </AskingAbout>
        );
    }
    if (access === "unknown" && !unreachable) return <Loading />;
    if (access === "not found") return <ReviewNotOpened reload={reload} />;
    return (
        <Alone>
            <div role="alert">
                <h1>Sleuth can’t be reached</h1>
                <p>Check your connection. This page keeps trying.</p>
            </div>
            <button className="btn" onClick={reload}>
                Try again
            </button>
        </Alone>
    );
}

const Loading = () => (
    <div className="review">
        <header className="top">
            <BrandWithLink />
        </header>
        <main>
            <div className="instead">
                <div>
                    <div className="message">
                        <p role="status">Loading the review…</p>
                    </div>
                </div>
                <div className="run" />
            </div>
        </main>
    </div>
);

function Loaded({ review, live }: { review: Review; live: boolean }) {
    const { title, url, latest } = review;
    const [shown, setShown] = useState(review.finished);
    const [atLatest, setAtLatest] = useState(false);
    const { finding } = page.useSearch();
    const [before, setBefore] = useState<string>();
    const main = useRef<HTMLElement>(null);

    const next = review.finished;
    const isSame = shown !== null && next !== null && isSameChange(shown, next);
    if (shown !== next && (!shown || !next || isSame || atLatest)) {
        setShown(next);
        if (!isSame) setAtLatest(false);
        if (shown && !isSame) setBefore(finding);
    }

    useTitle(title);

    const go = (change: () => void) => {
        change();
        main.current?.focus();
    };

    const isOlder = shown !== null && !isSameChange(shown, latest);
    const results = isOlder && atLatest ? null : shown;
    return (
        <div className="review">
            <ReviewBar review={review} results={results} live={live} />
            <p role="status" className="unseen">
                {announcement(review)}
            </p>
            {isOlder && (
                <OlderResults shown={shown} isShown={results !== null} latest={latest} next={next}>
                    {next && !isSame ? (
                        <button
                            className="link"
                            onClick={() => go(() => (setShown(next), setBefore(finding)))}
                        >
                            Show the new results
                        </button>
                    ) : results ? (
                        <button className="link" onClick={() => go(() => setAtLatest(true))}>
                            {["waiting", "running"].includes(latest.state.status)
                                ? "See its progress"
                                : "See why"}
                        </button>
                    ) : (
                        <button className="link" onClick={() => go(() => setAtLatest(false))}>
                            Back to the results
                        </button>
                    )}
                </OlderResults>
            )}
            <main ref={main} tabIndex={-1}>
                {results ? (
                    <Results
                        review={results}
                        wanted={finding === before ? undefined : finding}
                        latest={latest}
                        newerCheck={review.newerCheck}
                        pullUrl={url}
                    />
                ) : (
                    <Message url={url} about={latest}>
                        <LatestMessage latest={latest} />
                    </Message>
                )}
            </main>
        </div>
    );
}

function announcement({ latest, finished }: Review): string {
    const { word } = describe(latest);
    const isReviewed = latest.state.status === "published" && latest.kind === "review";
    if (isReviewed && finished?.details && isSameChange(finished, latest)) {
        const result = resultWord(finished);
        const { findings, files } = finished.details;
        return findings.length === 0 && files.read === 0 ? result : `${word}: ${result}`;
    }
    return latest.stage ? `${word}: ${STAGE_NAMES[latest.stage]}` : word;
}

type ResultsProps = {
    review: FinishedReview;
    wanted: string | undefined;
    latest: Review["latest"];
    newerCheck: Review["newerCheck"];
    pullUrl: string;
};

function Results({ review, wanted, latest, newerCheck: lastCheck, pullUrl }: ResultsProps) {
    const { kind, details, url } = review;
    const newerCheck = newerThan(review, lastCheck);
    if (!details) {
        return (
            <Message url={url} action="Read the review on GitHub" about={review}>
                <h2>The results are only on GitHub</h2>
                <p>
                    Sleuth posted this review, but was interrupted before it could keep the results
                    here. That doesn’t mean nothing was found.
                </p>
            </Message>
        );
    }
    const { findings, notFound, dependencies, files } = details;
    const isMissing =
        wanted !== undefined && ![...findings, ...notFound].some(({ id }) => id === wanted);
    if (findings.length + notFound.length > 0) {
        return (
            <FindingPanes
                key={`${review.headSha} ${review.base}`}
                details={details}
                isMissing={isMissing}
                of={review}
                latest={latest}
                newerCheck={newerCheck}
            />
        );
    }
    const missing = isMissing && (
        <p className="notice">
            <strong>{NOT_IN_REVIEW}.</strong> It may be from an older review.
        </p>
    );
    const isCheck = kind === "dependency check";
    return (
        <Message url={pullUrl} about={review} files={isCheck ? undefined : files} hasContent>
            {missing}
            {isCheck ? (
                <LatestMessage latest={{ kind, state: { status: "published" }, stage: null }} />
            ) : (
                <NothingFound files={files} />
            )}
            <Dependencies
                dependencies={dependencies}
                of={review}
                latest={latest}
                newerCheck={newerCheck}
            />
        </Message>
    );
}
