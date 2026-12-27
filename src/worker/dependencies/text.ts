import { Markdown, markdown } from "@/worker/lib/markdown.ts";
import type { CheckedPackage, DependencyCheck, LockfileReason, PackageReason } from "./check.ts";

export const MAX_DEPENDENCY_TEXT = 20_000;

export const LOCKFILE_REASONS: Record<LockfileReason, string> = {
    unsupported: "this lockfile's format isn't supported",
    "too large": "the lockfile is too large",
    unreadable: "the lockfile couldn't be read",
    "over the limit": "too many lockfiles changed",
    link: "it is reached through a symbolic link, which isn't followed",
    "only now": "it may be in effect only now, because another lockfile was removed",
};

export const PACKAGE_REASONS: Record<PackageReason, string> = {
    "not from npm": "not a public npm package",
    "private registry": "the repository's settings name another registry",
    "unclear registry": "a file that may name another registry couldn't be followed",
    "no usable hash": "the lockfile has no hash to compare",
    "over the limit": "over the limit for one review",
    "npm unavailable": "npm didn't answer",
    "not on npm": "not found on npm",
    "different on npm": "npm has other contents for this version",
    "not scanned": "Socket has no result",
    "Socket unavailable": "Socket didn't answer",
};

const ALERTS: Record<string, string> = {
    malware: "known malware",
    gptMalware: "possible malware",
    didYouMean: "possible typosquat",
    gptDidYouMean: "possible typosquat",
    criticalCVE: "critical vulnerability",
    troll: "protestware or unwanted behaviour",
};

export const alertText = (type: string): string | undefined =>
    Object.hasOwn(ALERTS, type) ? ALERTS[type] : undefined;

export function dependencyText({
    lockfiles,
    packages,
    unlisted,
    linksUnknown,
}: DependencyCheck): Markdown {
    const alerts: Markdown[] = [];
    const clean: Markdown[] = [];
    const unchecked = new Map<PackageReason, Markdown[]>();
    for (const checked of packages) {
        const { result } = checked;
        if (result.status === "not checked") {
            const others = unchecked.get(result.reason) ?? [];
            unchecked.set(result.reason, [...others, title(checked)]);
        } else if (result.alerts.length === 0) clean.push(title(checked));
        else {
            const list = result.alerts.map(
                ({ type, severity }) =>
                    markdown`${alertText(type) ?? Markdown.code(type)} (${plain(severity)})`,
            );
            alerts.push(markdown`- ${title(checked)}: ${Markdown.join(list, ", ")}`);
        }
    }

    const lines = [...alerts];
    if (clean.length > 0) {
        lines.push(markdown`- No alerts from Socket: ${Markdown.join(clean, ", ")}`);
    }
    for (const { path, reason } of lockfiles) {
        lines.push(
            markdown`- **Not checked**, ${LOCKFILE_REASONS[reason]}: ${Markdown.code(path)}`,
        );
    }
    if (linksUnknown) {
        lines.push(markdown`
- **Not checked**: whether this affects other lockfiles, because the list of files couldn't be read
        `);
    }
    for (const [reason, titles] of unchecked) {
        lines.push(markdown`- **Not checked**, ${PACKAGE_REASONS[reason]}: ${some(titles)}`);
    }
    if (unlisted > 0) lines.push(markdown`- **Not checked**: ${unlisted} more packages`);

    const shown: Markdown[] = [];
    let length = 0;
    for (const line of lines) {
        length += line.text.length + 1;
        if (length > MAX_DEPENDENCY_TEXT - 1_000) {
            shown.push(markdown`
- and more, which didn't fit here
            `);
            break;
        }
        shown.push(line);
    }
    return markdown`### Dependency check

Packages this pull request adds or changes, looked up with Socket. "Not checked" doesn't mean safe.

${Markdown.join(shown, "\n")}`;
}

const MAX_TITLES = 30;

function some(titles: Markdown[]): Markdown {
    const more = titles.length - MAX_TITLES;
    const list = Markdown.join(titles.slice(0, MAX_TITLES), ", ");
    return more > 0 ? markdown`${list} and ${more} more` : list;
}

function title({ name, version, sameVersion }: CheckedPackage): Markdown {
    if (!name)
        return markdown`
a package without a proper name
        `;
    const id = version
        ? markdown`${Markdown.code(name)} ${Markdown.code(version)}`
        : Markdown.code(name);
    return sameVersion ? markdown`${id} (same version, new contents)` : id;
}

const plain = (severity: string) => (/^[a-z]+$/i.test(severity) ? severity : "unknown");
