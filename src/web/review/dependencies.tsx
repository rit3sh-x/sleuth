import { type ReactNode, useId, useState } from "react";
import type { Review, ShownDependencies } from "@/shared/api.ts";
import { Icon } from "@/web/components/icon.tsx";
import { shortSha } from "./finding.tsx";
import { isSameChange } from "./review-state.tsx";

const SOME = 12;

export const DependencyAlerts = ({ count }: { count: number }) =>
    count > 0 && (
        <p className="alert">
            <Icon name="alert" />
            {count === 1 ? "1 dependency alert" : `${count} dependency alerts`}
        </p>
    );

export const countAlerted = (dependencies: ShownDependencies | null) =>
    dependencies?.packages.filter(({ alerts }) => alerts.length > 0).length ?? 0;

type Props = {
    dependencies: ShownDependencies | null;
    of: { headSha: string; base: string | null };
    latest: Review["latest"];
    newerCheck: Review["newerCheck"];
};

export function Dependencies({ dependencies, of, latest, newerCheck }: Props) {
    if (!newerCheck) return <Checked dependencies={dependencies} title="Dependencies" />;
    const isSameCommit = newerCheck.headSha === of.headSha;
    const isLatest = isSameChange(newerCheck, latest);
    const namesBase = isSameCommit || (newerCheck.headSha === latest.headSha && !isLatest);
    const against = ({ headSha, base }: Props["of"]) => (
        <>
            Dependencies at {shortSha(headSha)}
            {namesBase && base !== null && (
                <>
                    {" "}
                    compared with <code>{base}</code>
                </>
            )}
        </>
    );
    return (
        <>
            <Checked
                dependencies={newerCheck.dependencies}
                title={
                    <>
                        {against(newerCheck)}
                        {!isSameCommit && isLatest && ", the latest commit"}
                    </>
                }
            />
            <Checked dependencies={dependencies} title={against(of)} />
        </>
    );
}

type CheckedProps = { dependencies: ShownDependencies | null; title: ReactNode };

export function Checked({ dependencies, title }: CheckedProps) {
    const [all, setAll] = useState(false);
    if (!dependencies) {
        return (
            <Section title={title}>
                <p>No lockfile adds or changes a package.</p>
            </Section>
        );
    }
    const { packages, lockfiles, unlisted, linksUnknown } = dependencies;
    const unchecked = packages.filter(({ notChecked }) => notChecked).length + unlisted;
    const alerted = countAlerted(dependencies);
    const rank = ({ alerts, notChecked }: (typeof packages)[number]) =>
        alerts.length > 0 ? 0 : notChecked ? 1 : 2;
    const sorted = packages.toSorted((a, b) => rank(a) - rank(b));
    const shown = all ? sorted : sorted.slice(0, SOME);
    const total = packages.length + unlisted;
    return (
        <Section title={title}>
            {alerted > 0 && (
                <p className="alert">
                    <Icon name="alert" />
                    <strong>
                        {alerted} of {total} {alerted === 1 ? "has" : "have"} an alert.
                    </strong>
                </p>
            )}
            {(unchecked > 0 || lockfiles.length > 0) && (
                <p>
                    <strong>
                        {unchecked > 0 && `${unchecked} of ${total} not checked.`}
                        {lockfiles.length > 0 &&
                            ` ${lockfiles.length === 1 ? "A lockfile was" : `${lockfiles.length} lockfiles were`} not checked.`}
                    </strong>{" "}
                    That doesn’t mean they are safe.
                </p>
            )}
            {linksUnknown && (
                <p>
                    <strong>Not checked:</strong> whether this affects other lockfiles, because the
                    list of files couldn’t be read
                </p>
            )}
            <ul>
                {lockfiles.map(({ path, notChecked }) => (
                    <li key={path}>
                        <code>{path}</code>
                        <p>
                            <strong>Not checked:</strong> {notChecked}
                        </p>
                    </li>
                ))}
                {shown.map(({ name, version, sameVersion, alerts, notChecked }, index) => (
                    <li key={index}>
                        <code>{name ?? "Package without a proper name"}</code>{" "}
                        {version && <span className="version">{version}</span>}
                        {sameVersion && <p>Same version as before, but new contents</p>}
                        {alerts.map(({ text, severity }, index) => (
                            <p key={index} className="alert">
                                <Icon name="alert" />
                                <span>
                                    <strong>Alert:</strong> {text} ({severity})
                                </span>
                            </p>
                        ))}
                        {notChecked && (
                            <p>
                                <strong>Not checked:</strong> {notChecked}
                            </p>
                        )}
                        {!notChecked && alerts.length === 0 && <p>No alerts from Socket</p>}
                    </li>
                ))}
            </ul>
            {sorted.length > shown.length && (
                <button className="btn" onClick={() => setAll(true)}>
                    Show all {sorted.length} packages
                </button>
            )}
            {unlisted > 0 && <p>{unlisted} more weren’t checked and aren’t listed.</p>}
        </Section>
    );
}

function Section({ title, children }: { title: ReactNode; children: ReactNode }) {
    const id = useId();
    return (
        <section className="dependencies" aria-labelledby={id}>
            <h2 id={id}>{title}</h2>
            {children}
        </section>
    );
}
