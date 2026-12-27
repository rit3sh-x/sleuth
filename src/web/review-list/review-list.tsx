import { getRouteApi, Link } from "@tanstack/react-router";
import { useRef, useState } from "react";
import type { ListedReview, ReviewList } from "@/shared/api.ts";
import { Mark } from "@/web/components/brand.tsx";
import { Icon } from "@/web/components/icon.tsx";
import { Path } from "@/web/components/path.tsx";
import { timeAgo } from "@/web/lib/time.ts";
import { DependencyAlerts } from "@/web/review/dependencies.tsx";
import { SeverityLabel } from "@/web/review/finding.tsx";
import { DeletionNotice } from "@/web/review/review-notes.tsx";
import { command, countFindings, describe } from "@/web/review/review-state.tsx";

const page = getRouteApi("/");

type Props = { list?: ReviewList; unreachable: boolean; reload: () => void };

export function ReviewListScreen({ list, unreachable, reload }: Props) {
    const isLoading = !list && !unreachable;
    const hasReviews = list !== undefined && list.reviews.length > 0;
    return (
        <>
            <header className="top">
                <div className="brand">
                    <Mark />
                    Sleuth
                </div>
                <SignOut />
            </header>
            <div role="status">
                {unreachable && list && (
                    <p className="banner">
                        <strong>Sleuth can’t be reached.</strong> This list may be out of date.
                    </p>
                )}
                {!unreachable && hasReviews && list.incomplete && (
                    <p className="banner">
                        <strong>Some pull requests may be missing.</strong> GitHub hasn’t confirmed
                        your access to everything yet. This page tries again every minute.
                    </p>
                )}
            </div>
            <div className={isLoading || hasReviews ? "home listing" : "home ground"}>
                {hasReviews ? (
                    <Reviews reviews={list.reviews} />
                ) : isLoading ? (
                    <main>
                        <header className="heading">
                            <h1>Reviews</h1>
                        </header>
                        <p role="status" className="loading">
                            Loading reviews…
                        </p>
                    </main>
                ) : (
                    <main className="message">
                        <NoReviews list={list} reload={reload} />
                    </main>
                )}
                <footer className="kept">
                    <DeletionNotice />
                </footer>
            </div>
        </>
    );
}

const HOW_IT_GOES = [
    "Someone opens or updates a pull request.",
    "The review starts after 2 minutes without a new commit.",
    "Findings appear here, and as comments on GitHub.",
];

function NoReviews({ list, reload }: Omit<Props, "unreachable">) {
    const tryAgain = (
        <button className="btn" onClick={reload}>
            Try again
        </button>
    );
    if (!list) {
        return (
            <>
                <h1>Sleuth can’t be reached</h1>
                <p>Check your connection, then try again.</p>
                {tryAgain}
            </>
        );
    }
    if (list.incomplete) {
        return (
            <>
                <h1>GitHub couldn’t confirm your access</h1>
                <p>Reviews are only shown once GitHub says you can open their repository.</p>
                {tryAgain}
            </>
        );
    }
    return (
        <>
            <h1>No pull requests yet</h1>
            <p>
                This list is for repositories that use Sleuth and that you can open on GitHub. It
                fills by itself:
            </p>
            <ol className="stages">
                {HOW_IT_GOES.map((text, index) => (
                    <li key={text}>
                        <span className="marker" aria-hidden="true">
                            {index + 1}
                        </span>
                        <span>{text}</span>
                    </li>
                ))}
            </ol>
            <p>
                For a pull request that is open already, comment {command} on it. You need write
                access to the repository.
            </p>
            <p>
                If Sleuth was installed for an organization after you signed in, sign out and in
                again to see its reviews.
            </p>
        </>
    );
}

type Group = { repository: ListedReview["repository"]; reviews: ListedReview[] };

function byRepository(reviews: ListedReview[]): Group[] {
    const groups = new Map<number, Group>();
    for (const review of reviews) {
        const { repository } = review;
        const group = groups.get(repository.id);
        if (group) group.reviews.push(review);
        else groups.set(repository.id, { repository, reviews: [review] });
    }
    return [...groups.values()];
}

const nameOf = ({ owner, name }: ListedReview["repository"]) => `${owner}/${name}`;
const SEVERITIES = ["High", "Medium", "Low"] as const;

const worstOf = ({ reviews }: Group) =>
    SEVERITIES.find((name) => reviews.some(({ severities }) => severities?.[name]));

function Reviews({ reviews }: { reviews: ListedReview[] }) {
    const { repository: chosen } = page.useSearch();
    const navigate = page.useNavigate();
    const heading = useRef<HTMLHeadingElement>(null);
    const groups = byRepository(reviews);
    const only = groups.find(({ repository }) => String(repository.id) === chosen);
    const isMissing = chosen !== undefined && !only;
    const shown = isMissing ? [] : only ? [only] : groups;
    const choose = (id?: string) =>
        void navigate({ search: id ? { repository: id } : {}, replace: true });
    return (
        <>
            <RepositoryPane groups={groups} chosen={isMissing ? "missing" : only} choose={choose} />
            <main>
                <header className="heading">
                    <h1 ref={heading} tabIndex={-1}>
                        Reviews
                    </h1>
                    {groups.length > 1 && (
                        <RepositoryMenu
                            groups={groups}
                            chosen={isMissing ? "missing" : only}
                            choose={choose}
                        />
                    )}
                </header>
                {isMissing && (
                    <NotListed
                        showAll={() => {
                            choose();
                            heading.current?.focus();
                        }}
                    />
                )}
                {shown.map(({ repository, reviews }) => (
                    <section key={repository.id} aria-labelledby={`repository-${repository.id}`}>
                        <h2 id={`repository-${repository.id}`}>
                            <Path text={nameOf(repository)} />
                        </h2>
                        <ul className="reviews">
                            {reviews.map((review) => (
                                <Row key={review.number} review={review} />
                            ))}
                        </ul>
                    </section>
                ))}
            </main>
        </>
    );
}

type ChoiceProps = {
    groups: Group[];
    chosen: Group | "missing" | undefined;
    choose: (id?: string) => void;
};

function RepositoryPane({ groups, chosen, choose }: ChoiceProps) {
    const chosenId = chosen === "missing" ? undefined : chosen?.repository.id;
    return (
        <nav className="repositories" aria-label="Repositories">
            <h2>Repositories</h2>
            {groups.length > 1 && (
                <button aria-current={chosen === undefined} onClick={() => choose()}>
                    All repositories
                </button>
            )}
            {groups.map((group) => {
                const { repository } = group;
                const worst = worstOf(group);
                const content = (
                    <>
                        <span className="name">
                            <Path text={nameOf(repository)} />
                        </span>
                        {worst && <SeverityLabel severity={worst} />}
                    </>
                );
                if (groups.length === 1)
                    return (
                        <p key={repository.id} className="only">
                            {content}
                        </p>
                    );
                return (
                    <button
                        key={repository.id}
                        aria-current={repository.id === chosenId}
                        onClick={() => choose(String(repository.id))}
                    >
                        {content}
                    </button>
                );
            })}
        </nav>
    );
}

const RepositoryMenu = ({ groups, chosen, choose }: ChoiceProps) => (
    <select
        aria-label="Repository"
        value={chosen === "missing" ? chosen : (chosen?.repository.id ?? "")}
        onChange={({ target }) => choose(target.value)}
    >
        {chosen === "missing" && (
            <option value="missing" disabled hidden>
                Choose a repository
            </option>
        )}
        <option value="">All repositories</option>
        {groups.map((group) => {
            const { repository } = group;
            const worst = worstOf(group);
            return (
                <option key={repository.id} value={repository.id}>
                    {nameOf(repository) + (worst ? ` (${worst})` : "")}
                </option>
            );
        })}
    </select>
);

const NotListed = ({ showAll }: { showAll: () => void }) => (
    <div className="message">
        <h2>This repository isn’t in your list</h2>
        <p>
            It shows repositories that have pull requests in Sleuth and that you can open on GitHub.
        </p>
        <button className="btn" onClick={showAll}>
            Show all repositories
        </button>
    </div>
);

function Row({ review }: { review: ListedReview }) {
    const { repository, number, title, findingCount, filesRead, lastRunAt } = review;
    const { word, detail } = describe(review);
    return (
        <li>
            <Link
                to="/reviews/$repositoryId/$number"
                params={{ repositoryId: String(repository.id), number: String(number) }}
            >
                {title}
            </Link>
            <Outcome review={review} />
            <p className="more">
                #{number}
                {findingCount !== null && filesRead !== 0 && <> · {word}</>}
                {detail && <> · {detail}</>}
            </p>
            <p className="last">
                {lastRunAt === null ? (
                    "Not run yet"
                ) : (
                    <>
                        Last run{" "}
                        <time
                            dateTime={new Date(lastRunAt).toISOString()}
                            title={new Date(lastRunAt).toLocaleString()}
                        >
                            {timeAgo(lastRunAt)}
                        </time>
                    </>
                )}
            </p>
        </li>
    );
}

function Outcome({ review }: { review: ListedReview }) {
    const { findingCount, severities, filesRead } = review;
    const { icon, word } = describe(review);
    if (!findingCount) {
        return (
            <div className={icon === "stop" ? "outcome failed" : "outcome"}>
                <p>
                    {icon && <Icon name={icon} />}
                    {findingCount === null ? word : countFindings(findingCount, filesRead)}
                </p>
                <DependencyNote review={review} />
            </div>
        );
    }
    return (
        <div className="outcome found">
            <strong>{countFindings(findingCount, filesRead)}</strong>
            {severities && (
                <p className="severities">
                    {SEVERITIES.filter((name) => severities[name] > 0).map((name) => (
                        <SeverityLabel key={name} severity={name} count={severities[name]} />
                    ))}
                </p>
            )}
            <DependencyNote review={review} />
        </div>
    );
}

function DependencyNote({ review: { dependencies } }: { review: ListedReview }) {
    if (!dependencies) return null;
    const { alerts, allChecked } = dependencies;
    return (
        <>
            <DependencyAlerts count={alerts} />
            {!allChecked && <p className="unchecked">Not all dependencies checked</p>}
        </>
    );
}

function SignOut() {
    const [failed, setFailed] = useState(false);
    const signOut = async () => {
        const response = await fetch("/api/auth/sign-out", { method: "POST" }).catch(() => null);
        if (response?.ok) location.assign("/");
        else setFailed(true);
    };
    return (
        <div className="sign-out">
            <span role="status">{failed && "That didn’t work. Try again."}</span>
            <button className="btn" onClick={signOut}>
                Sign out
            </button>
        </div>
    );
}
