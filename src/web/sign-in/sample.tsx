import type { EvidenceStep, ShownDependencies, ShownFinding, ShownQuestion } from "@/shared/api.ts";
import { Icon } from "@/web/components/icon.tsx";
import { Exchange } from "@/web/questions/exchange.tsx";
import { Checked } from "@/web/review/dependencies.tsx";
import { Code, SeverityLabel, Step, Trail } from "@/web/review/finding.tsx";

const step = (step: Omit<EvidenceStep, "url">) => ({ ...step, url: null });

const CAUSE = step({
    file: "src/orders/cancel.ts",
    line: 24,
    change: "removed",
    quote: "shipping.remove(order.id);",
    shows: "Cancelling no longer takes the order off the shipping list.",
});

const FINDING: ShownFinding = {
    id: "cancelled",
    reviewId: 1,
    headSha: "",
    title: "A cancelled order can still be shipped",
    severity: "High",
    trigger: "A customer cancels an order that is waiting to be packed.",
    actual: "The order is cancelled, and the parcel goes out anyway.",
    expected: "A cancelled order is never shipped.",
    assumes: null,
    foundBefore: false,
    commentUrl: null,
    steps: [
        CAUSE,
        step({
            file: "src/shipping/pack.ts",
            line: 51,
            change: null,
            quote: "for (const order of list) {\n  await ship(order);\n}",
            shows: "Everything on that list is shipped. Nothing checks whether it was cancelled.",
        }),
    ],
};

export const SampleFinding = () => {
    const { severity, title, trigger, steps, actual, expected } = FINDING;
    return (
        <section className="sample evidence" aria-labelledby="sample">
            <div className="lead">
                <p className="invented">An example, with invented code</p>
                <header className="finding-head">
                    <div className="facts">
                        <SeverityLabel severity={severity} />
                    </div>
                    <h2 id="sample">{title}</h2>
                </header>
                <p className="when">
                    <strong>When:</strong> {trigger}
                </p>
            </div>
            <Trail steps={steps} actual={actual} expected={expected} />
        </section>
    );
};

const HARMLESS: EvidenceStep[] = [
    step({
        file: "src/orders/total.ts",
        line: 9,
        change: "added",
        quote: "return items[0].currency;",
        shows: "This new line fails if an order has no items.",
    }),
    step({
        file: "src/orders/create.ts",
        line: 31,
        change: null,
        quote: 'if (items.length === 0) {\n  return badRequest("No items");\n}',
        shows: "But an order without items is refused before it is saved, and nothing removes items later.",
    }),
];

export const SampleDropped = () => (
    <div className="evidence">
        <p className="invented">Another invented example</p>
        <ol className="trail">
            {HARMLESS.map((step, index) => (
                <li
                    key={step.file}
                    className={index === HARMLESS.length - 1 ? "prevents" : undefined}
                >
                    <Step step={step} number={index + 1} />
                </li>
            ))}
            <li className="dropped">
                <span className="marker">
                    <Icon name="ended" />
                </span>
                <p>
                    <strong>Dropped.</strong> The failure can’t happen, so nothing is posted.
                </p>
            </li>
        </ol>
    </div>
);

export const SampleComment = () => {
    const { severity, title, trigger, actual, expected } = FINDING;
    return (
        <div className="comment evidence">
            <p className="invented">The comment for the invented finding above</p>
            <div className="trail">
                <Code step={CAUSE} />
            </div>
            <div className="says">
                <p>
                    <strong>
                        {severity}: {title}
                    </strong>
                </p>
                <p>
                    <strong>When:</strong> {trigger}
                </p>
                <p>
                    <strong>What happens:</strong> {actual}
                </p>
                <p>
                    <strong>Expected:</strong> {expected}
                </p>
            </div>
        </div>
    );
};

const QUESTION: ShownQuestion = {
    id: "sample",
    askedBy: "mira",
    mine: false,
    askedAt: new Date(2026, 0, 12, 10, 42).getTime(),
    reviewId: FINDING.reviewId,
    headSha: FINDING.headSha,
    base: null,
    text: "Doesn’t ship() refuse a cancelled order?",
    answer: {
        status: "answered",
        parts: [
            { text: "No. `ship` only checks that the order has an address: " },
            { file: "src/shipping/ship.ts", line: 8, step: null, url: null },
            { text: ". It never looks at the order’s status." },
        ],
        notChecked:
            "whether the parcel service refuses it, because that code isn’t in this repository.",
    },
};

export const SampleQuestion = () => (
    <>
        <p className="invented">An invented question about the same finding</p>
        <ol className="chat">
            <Exchange question={QUESTION} finding={FINDING} askAgain={() => {}} />
        </ol>
    </>
);

const DEPENDENCIES: ShownDependencies = {
    packages: [
        {
            name: "example-parcel-labels",
            version: "2.1.0",
            sameVersion: false,
            alerts: [{ text: "possible typosquat", severity: "high" }],
            notChecked: null,
        },
        {
            name: "@example/prices",
            version: "0.9.2",
            sameVersion: false,
            alerts: [],
            notChecked: "the repository's settings name another registry",
        },
        {
            name: "example-dates",
            version: "4.0.1",
            sameVersion: false,
            alerts: [],
            notChecked: null,
        },
    ],
    lockfiles: [],
    unlisted: 0,
};

export const SampleDependencies = () => (
    <div className="packages">
        <p className="invented">Invented packages</p>
        <Checked dependencies={DEPENDENCIES} title="Dependencies" />
    </div>
);
