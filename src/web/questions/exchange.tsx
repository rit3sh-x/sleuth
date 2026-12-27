import type { Citation, ShownAnswer, ShownFinding, ShownQuestion } from "@/shared/api.ts";
import { Icon } from "@/web/components/icon.tsx";
import { timeAt } from "@/web/lib/time.ts";
import { shortSha } from "@/web/review/finding.tsx";

type ExchangeProps = { question: ShownQuestion; finding: ShownFinding; askAgain: () => void };

export function Exchange({ question, finding, askAgain }: ExchangeProps) {
    const { id, askedBy, mine, askedAt, reviewId, text, answer } = question;
    const isSameEvidence = reviewId !== null && reviewId === finding.reviewId;
    return (
        <li id={`question-${id}`}>
            <p className="who">
                <strong>{askedBy}</strong>
                {mine && " (you)"} asked{" "}
                <time dateTime={new Date(askedAt).toISOString()}>{timeAt(askedAt)}</time>
                {!isSameEvidence && <OtherEvidence question={question} finding={finding} />}
            </p>
            <p className="asked">{text}</p>
            <p className="who">
                <strong>Sleuth</strong>
            </p>
            <Answer answer={answer} isSameEvidence={isSameEvidence} askAgain={askAgain} />
        </li>
    );
}

function OtherEvidence({ question, finding }: Pick<ExchangeProps, "question" | "finding">) {
    const { headSha, base } = question;
    if (headSha !== finding.headSha) return <>, about {shortSha(headSha)}</>;
    return (
        <>
            , about another review of {shortSha(headSha)}
            {base !== null && (
                <>
                    , compared with <code>{base}</code>
                </>
            )}
        </>
    );
}

type AnswerProps = { answer: ShownAnswer; isSameEvidence: boolean; askAgain: () => void };

function Answer({ answer, isSameEvidence, askAgain }: AnswerProps) {
    if (answer.status === "waiting") {
        return (
            <p className="waiting">
                <Icon name="now" />
                Reading the code. You can leave this page meanwhile.
            </p>
        );
    }
    if (answer.status !== "answered") {
        return (
            <p>
                {answer.status === "failed"
                    ? "This couldn’t be answered. "
                    : "Today’s AI quota ran out before this was answered. "}
                {answer.status === "failed" && (
                    <button className="link" onClick={askAgain}>
                        Ask again
                    </button>
                )}
            </p>
        );
    }
    const { parts, notChecked } = answer;
    const isCited = parts.some((part) => "file" in part);
    return (
        <>
            {parts.length > 0 && (
                <p className="answer">
                    {parts.map((part, index) => {
                        if ("text" in part) return <Prose key={index} text={part.text} />;
                        if ("file" in part)
                            return (
                                <Cite key={index} citation={part} isSameEvidence={isSameEvidence} />
                            );
                        return (
                            <span key={index} className="not-found">
                                <code>{part.notFound}</code> (not in the code that Sleuth read)
                            </span>
                        );
                    })}
                </p>
            )}
            {!isCited && (
                <p className="caution">
                    <strong>Not backed by code.</strong> No line that Sleuth read supports this
                    answer.
                </p>
            )}
            {notChecked && (
                <p className="caution">
                    <strong>Not checked:</strong> {notChecked}
                </p>
            )}
        </>
    );
}

const Prose = ({ text }: { text: string }) =>
    text
        .split(/`([^`\n]+)`/)
        .map((part, index) => (index % 2 ? <code key={index}>{part}</code> : part));

function Cite({ citation, isSameEvidence }: { citation: Citation; isSameEvidence: boolean }) {
    const { file, line, step, url } = citation;
    const place = `${file}:${line}`;
    if (step !== null && isSameEvidence) {
        return (
            <button
                className="cite"
                aria-label={`${place}, go to step ${step}`}
                onClick={() => goToStep(step)}
            >
                {place}
            </button>
        );
    }
    if (!url) return <code>{place}</code>;
    return (
        <a className="cite" href={url} aria-label={`${place}, on GitHub`}>
            {place}
        </a>
    );
}

const FLASH_MS = 1_400;

function goToStep(number: number): void {
    const step = document.getElementById(`step-${number}`);
    if (!step) return;
    step.scrollIntoView({ block: "center", behavior: motion() });
    step.focus({ preventScroll: true });
    step.classList.add("cited");
    setTimeout(() => step.classList.remove("cited"), FLASH_MS);
}

export const motion = (): ScrollBehavior =>
    matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
