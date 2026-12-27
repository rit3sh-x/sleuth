import { getRouteApi, useRouter } from "@tanstack/react-router";
import { type RefCallback, useEffect, useRef } from "react";
import type { FinishedReview, Review, ShownFinding } from "@/shared/api.ts";
import { Path } from "@/web/components/path.tsx";
import { Questions } from "@/web/questions/questions.tsx";
import { Dependencies } from "./dependencies.tsx";
import { Finding, SeverityLabel } from "./finding.tsx";
import { HowRead, NothingFound } from "./review-notes.tsx";
import { useFindingKeys } from "./use-finding-keys.ts";

const page = getRouteApi("/reviews/$repositoryId/$number");

export const NOT_IN_REVIEW = "This finding isn’t in this review";

type Props = {
    details: NonNullable<FinishedReview["details"]>;
    isMissing: boolean;
    of: { headSha: string; base: string | null };
    latest: Review["latest"];
    newerCheck: Review["newerCheck"];
};

const SIDE_BY_SIDE = "(min-width: 721px) and (min-height: 480px)";

export function FindingPanes({ details, isMissing, of, latest, newerCheck }: Props) {
    const { findings, notFound, compared, dependencies, files } = details;
    const all = [...findings, ...notFound];
    const { finding: address } = page.useSearch();
    const navigate = page.useNavigate();
    const { history } = useRouter();
    const opened = all.find(({ id }) => id === address);
    const selected = isMissing ? undefined : (opened ?? findings[0]);
    const heading = useRef<HTMLHeadingElement>(null);
    const box = useRef<HTMLTextAreaElement>(null);
    const rows = useRef(new Map<string, HTMLButtonElement>());
    const focusNext = useRef<"heading" | { row: string } | null>(null);

    const isSideBySide = () => matchMedia(SIDE_BY_SIDE).matches;

    const open = (id: string, { byKey = false } = {}) => {
        const search = { finding: id };
        if (isSideBySide()) {
            if (byKey) focusNext.current = { row: id };
            void navigate({ search, replace: true, resetScroll: false });
        } else {
            focusNext.current = "heading";
            if (opened) void navigate({ search, replace: true, state: true });
            else void navigate({ search, state: { fromList: true } });
        }
    };

    const close = () => {
        if (history.location.state.fromList) return history.back();
        void navigate({ search: {}, replace: true });
    };

    const last = useRef({ address, row: opened?.id });
    useEffect(() => {
        const { address: from, row } = last.current;
        last.current = { address, row: opened?.id };
        if (from === address) return;
        const target =
            focusNext.current ??
            (isSideBySide() ? null : address ? "heading" : { row: row ?? all[0]!.id });
        focusNext.current = null;
        if (target === "heading") {
            window.scrollTo(0, 0);
            heading.current?.focus({ preventScroll: true });
        } else if (target) rows.current.get(target.row)?.focus();
    });

    const keys = useFindingKeys({
        move(step) {
            const from = selected ? all.indexOf(selected) : -1;
            const next = all[from + step];
            if (next) open(next.id, { byKey: true });
        },
        ask() {
            if (!box.current?.checkVisibility()) return false;
            box.current.focus();
            return true;
        },
    });

    const list = (findings: ShownFinding[]) => (
        <ul className="findings">
            {findings.map((finding) => (
                <Row
                    key={finding.id}
                    finding={finding}
                    isSelected={finding === selected}
                    open={() => open(finding.id)}
                    buttonRef={(button) => {
                        if (button) rows.current.set(finding.id, button);
                        else rows.current.delete(finding.id);
                    }}
                />
            ))}
        </ul>
    );
    const backToList = (
        <button className="link back" onClick={close}>
            All findings
        </button>
    );

    return (
        <div className={opened || isMissing ? "panes opened" : "panes"}>
            <nav className="list" aria-label="Findings">
                <h2>Findings</h2>
                {findings.length > 0 ? (
                    list(findings)
                ) : (
                    <p>
                        {files.read === 0
                            ? "No code was read."
                            : "No actionable issues identified."}{" "}
                        That doesn’t mean the code is correct.
                    </p>
                )}
                {!compared && (
                    <p>
                        These couldn’t be compared with earlier reviews, so a comment on GitHub may
                        repeat an earlier one.
                    </p>
                )}
                {notFound.length > 0 && (
                    <>
                        <h2>Not found in the latest review</h2>
                        <p>They may be fixed, or the review may have missed them.</p>
                        {list(notFound)}
                    </>
                )}
                <Dependencies
                    dependencies={dependencies}
                    of={of}
                    latest={latest}
                    newerCheck={newerCheck}
                />
                <KeysSetting {...keys} />
                <HowRead files={files} />
            </nav>
            {selected ? (
                <>
                    <article className="evidence" key={selected.id}>
                        {backToList}
                        <Finding
                            finding={selected}
                            isFound={findings.includes(selected)}
                            headingRef={heading}
                        />
                    </article>
                    <Questions key={`questions ${selected.id}`} finding={selected} boxRef={box} />
                </>
            ) : (
                <div className="evidence nothing">
                    {isMissing ? (
                        <>
                            {backToList}
                            <h2 ref={heading} tabIndex={-1}>
                                {NOT_IN_REVIEW}
                            </h2>
                            <p>
                                It may be from an older review. Choose one from the list to see its
                                evidence.
                            </p>
                        </>
                    ) : (
                        <NothingFound files={files} />
                    )}
                </div>
            )}
        </div>
    );
}

type RowProps = {
    finding: ShownFinding;
    isSelected: boolean;
    open: () => void;
    buttonRef: RefCallback<HTMLButtonElement>;
};

function Row({ finding, isSelected, open, buttonRef }: RowProps) {
    const { severity, foundBefore, title, steps } = finding;
    const { file, line } = steps[0]!;
    return (
        <li>
            <button ref={buttonRef} aria-current={isSelected} onClick={open}>
                <span className="facts">
                    <SeverityLabel severity={severity} />
                    {foundBefore && <span>Still present</span>}
                </span>
                <strong>{title}</strong>
                <code>
                    <Path text={`${file}:${line}`} />
                </code>
            </button>
        </li>
    );
}

const KeysSetting = ({ enabled, setEnabled }: ReturnType<typeof useFindingKeys>) => (
    <label className="keys">
        <input
            type="checkbox"
            checked={enabled}
            onChange={({ target }) => setEnabled(target.checked)}
        />
        <span>
            Press <kbd>j</kbd> or <kbd>k</kbd> for the next or previous finding, and <kbd>/</kbd> to
            ask about it
        </span>
    </label>
);
