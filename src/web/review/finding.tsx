import { type Ref, useId } from "react";
import type { EvidenceStep, Severity, ShownFinding } from "@/shared/api.ts";
import { Icon } from "@/web/components/icon.tsx";
import { Path } from "@/web/components/path.tsx";

export const shortSha = (sha: string) => <code>{sha.slice(0, 7)}</code>;

export function SeverityLabel({ severity, count }: { severity: Severity; count?: number }) {
    return (
        <span className={`severity ${severity.toLowerCase()}`}>
            <Icon name={severity} />
            {count === undefined ? severity : `${count} ${severity}`}
        </span>
    );
}

type Props = { finding: ShownFinding; isFound: boolean; headingRef: Ref<HTMLHeadingElement> };

export function Finding({ finding, isFound, headingRef }: Props) {
    const { title, severity, trigger, actual, expected, assumes, commentUrl, foundBefore } =
        finding;
    return (
        <>
            <header className="finding-head">
                <div className="facts">
                    <SeverityLabel severity={severity} />
                    {foundBefore && <span>Still present</span>}
                    {commentUrl ? (
                        <a href={commentUrl}>View comment on GitHub</a>
                    ) : (
                        isFound && (
                            <span>Not commented on GitHub, where only the 10 most severe are</span>
                        )
                    )}
                </div>
                <h2 ref={headingRef} tabIndex={-1}>
                    {title}
                </h2>
            </header>
            {!isFound && (
                <p className="notice">
                    <strong>Not found in the latest review.</strong> It may be fixed, or the review
                    may have missed it. This evidence is from {shortSha(finding.headSha)}.
                </p>
            )}
            <p className="when">
                <strong>When:</strong> {trigger}
            </p>
            <Trail steps={finding.steps} actual={actual} expected={expected} />
            {assumes && (
                <p className="assumes">
                    <strong>Assumes:</strong> {assumes}
                </p>
            )}
        </>
    );
}

type TrailProps = Pick<ShownFinding, "steps" | "actual" | "expected">;

export function Trail({ steps, actual, expected }: TrailProps) {
    return (
        <ol className="trail">
            {steps.map((step, index) => (
                <li key={index} id={`step-${index + 1}`} tabIndex={-1}>
                    <Step step={step} number={index + 1} />
                </li>
            ))}
            <li className="end">
                <span className="marker">
                    <Icon name="stop" />
                </span>
                <dl className="result">
                    <div>
                        <dt>What happens</dt>
                        <dd>{actual}</dd>
                    </div>
                    <div>
                        <dt>What should happen</dt>
                        <dd>{expected}</dd>
                    </div>
                </dl>
            </li>
        </ol>
    );
}

export const Step = ({ step, number }: { step: EvidenceStep; number: number }) => (
    <>
        <span className="marker" aria-hidden="true">
            {number}
        </span>
        <p>
            {step.shows ??
                `This pull request ${step.change === "removed" ? "removed" : "changed"} this line.`}
        </p>
        <Code step={step} />
    </>
);

const CHANGES = { added: "changed line", removed: "removed line" };

export function Code({ step }: { step: EvidenceStep }) {
    const { file, line, change, quote, url } = step;
    const caption = useId();
    const lines = level(quote.split("\n"));
    const isSingle = lines.length === 1;
    const kind = change === "removed" || (change && isSingle) ? change : null;
    const sign = kind === "removed" ? "-" : kind === "added" ? "+" : " ";
    return (
        <figure>
            <figcaption>
                <span id={caption}>
                    <code>
                        <Path text={`${file}:${line}`} />
                    </code>
                    {change && `, ${CHANGES[change]}`}
                </span>
                {url && (
                    <a href={url} aria-label={`Open ${file}, line ${line}, on GitHub`}>
                        Open on GitHub
                    </a>
                )}
            </figcaption>
            <div className="code" role="region" aria-labelledby={caption}>
                <pre>
                    {lines.map((text, index) => (
                        <span key={index} className={kind ?? undefined}>
                            <i aria-hidden="true">{isSingle && line}</i>
                            <i aria-hidden="true">{sign}</i>
                            <span>{`${text}\n`}</span>
                        </span>
                    ))}
                </pre>
            </div>
        </figure>
    );
}

function level([first = "", ...others]: string[]): string[] {
    const spaces = others.filter((line) => line.trim()).map((line) => /^\s*/.exec(line)![0].length);
    const common = spaces.length > 0 ? Math.min(...spaces) : 0;
    return [first, ...others.map((line) => line.slice(common))];
}
