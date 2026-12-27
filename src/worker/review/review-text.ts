import { MAX_DEPENDENCY_TEXT } from "@/worker/dependencies/text.ts";
import type { PullRequestRef, ReviewComment } from "@/worker/github/github-client.ts";
import { commentUrl } from "@/worker/github/github-links.ts";
import { Markdown, markdown } from "@/worker/lib/markdown.ts";
import type { Finding, Severity } from "./findings.ts";
import type { FileSkipReason } from "./skipped-files.ts";
import {
    type EarlierFinding,
    type FoundFinding,
    type ReviewResult,
    toComment,
} from "./tracking.ts";

export type ReviewedFile = {
    path: string;
    status: string;
    previousPath?: string;
    unread?: "binary" | "cut-off" | "missing";
    skipped?: FileSkipReason;
    reviewed: boolean;
};

const MAX_LIST_LENGTH = 60_000 - MAX_DEPENDENCY_TEXT;
const MAX_FINDINGS_LENGTH = 10_000;

const UNREAD = {
    binary: markdown`: binary, not read`,
    "cut-off": markdown`: too large to read in full`,
    missing: markdown`: not a readable file`,
};

const SKIPPED: Record<FileSkipReason, Markdown> = {
    lockfile: markdown`: lockfile, skipped`,
    generated: markdown`: generated, skipped`,
    minified: markdown`: minified, skipped`,
    vendored: markdown`: vendored, skipped`,
    binary: markdown`: binary, skipped`,
};

export function reviewText(review: {
    headSha: string;
    mergeBaseSha: string;
    files: ReviewedFile[];
    findings: ReviewResult;
    pullRequest: PullRequestRef;
}): Markdown {
    const { headSha, mergeBaseSha, files, findings, pullRequest } = review;
    const { read, skipped, unchanged } = countFiles(files);
    const result = resultText(findings, pullRequest, read > 0);
    const opening =
        read > 0
            ? markdown`**Sleuth** read this pull request at commit ${headSha}, compared with ${mergeBaseSha}. The code was read, not run.`
            : markdown`**Sleuth** read no code of this pull request at commit ${headSha}, compared with ${mergeBaseSha}. Every changed file was skipped, or has no changed lines.`;
    const counts =
        read > 0
            ? `Reviewed ${count(read, "changed file")} and skipped ${skipped}`
            : `No changed file was read, ${skipped} skipped`;
    return markdown`${opening}

${result}

${counts}${skipped > 0 ? " (lockfiles, and generated, minified, vendored or binary files)" : ""}.${unchanged > 0 ? ` ${unchanged} more ${unchanged === 1 ? "has no changed lines, so its" : "have no changed lines, so their"} content was not read.` : ""}

Changed files (${files.length}):

${listed(files.map(fileLine), MAX_LIST_LENGTH - result.text.length)}`;
}

function listed(lines: Markdown[], maxLength: number): Markdown {
    let length = 0;
    const fitting = lines.findIndex(({ text }) => (length += text.length + 1) > maxLength);
    if (fitting < 0) return Markdown.join(lines, "\n");
    const more = markdown`- and ${lines.length - fitting} more`;
    return Markdown.join([...lines.slice(0, fitting), more], "\n");
}

const isSkipped = ({ skipped, unread }: ReviewedFile) =>
    Boolean(skipped) || unread === "binary" || unread === "missing";

const isUnchanged = (file: ReviewedFile) => !file.reviewed && !isSkipped(file);

export function countFiles(files: ReviewedFile[]) {
    const skipped = files.filter(isSkipped).length;
    const unchanged = files.filter(isUnchanged).length;
    return { read: files.length - skipped - unchanged, skipped, unchanged };
}

const count = (number: number, noun: string) => `${number} ${noun}${number === 1 ? "" : "s"}`;

function resultText(
    findings: ReviewResult,
    pullRequest: PullRequestRef,
    wasRead: boolean,
): Markdown {
    const { found, notFound, compared } = findings;
    const isCommented = ({ comments }: FoundFinding) => comments.length > 0;
    const lines = (findings: (FoundFinding | EarlierFinding)[]) =>
        listed(
            findings.map((finding) => findingLine(finding, pullRequest)),
            MAX_FINDINGS_LENGTH,
        );
    const stillPresent = found.filter(isCommented);
    const parts = [
        wasRead
            ? countText(findings)
            : markdown`No code was read, so this says nothing about whether the code is correct.`,
        ...(compared
            ? []
            : [
                  markdown`These findings could not be compared with earlier reviews, so a comment may repeat an earlier one.`,
              ]),
        ...(stillPresent.length > 0 ? [markdown`Still present:`, lines(stillPresent)] : []),
        ...(notFound.length > 0
            ? [
                  markdown`Not found in the latest review, which may have missed them:`,
                  lines(notFound),
              ]
            : []),
    ];
    return Markdown.join(parts, "\n\n");
}

function countText(findings: ReviewResult): Markdown {
    const { found } = findings;
    if (found.length === 0) return markdown`No actionable issues identified.`;
    const levels = (["High", "Medium", "Low"] satisfies Severity[]).flatMap((severity) => {
        const number = found.filter((finding) => finding.severity === severity).length;
        return number > 0 ? `${number} ${severity}` : [];
    });
    const uncommented = found.filter(({ comments }) => comments.length === 0).length;
    const now = toComment(findings).length;
    const more = uncommented - now;
    const most = `The ${now} most severe${uncommented < found.length ? " without a comment" : ""}`;
    return markdown`${count(found.length, "finding")}: ${levels.join(", ")}.${more > 0 ? ` ${most} are commented on, and ${more} more ${more === 1 ? "is" : "are"} in the web app.` : ""}`;
}

function findingLine(
    { severity, title, cause, comments }: FoundFinding | EarlierFinding,
    pullRequest: PullRequestRef,
): Markdown {
    const links = comments.map(
        (comment, index) =>
            markdown`[${index === 0 ? "original comment" : "another"}](${commentUrl(pullRequest, comment)})`,
    );
    const link = links.length > 0 ? markdown`: ${Markdown.join(links, ", ")}` : "";
    const plainTitle = withoutLinks(title).replace(/[\\`]/g, "\\$&");
    return markdown`- **${severity}: ${plainTitle}** in ${Markdown.code(cause.file)}, line ${cause.line}${link}`;
}

export const reviewComments = (findings: ReviewResult): ReviewComment[] =>
    toComment(findings).map((finding) => ({
        findingId: finding.id,
        path: finding.cause.file,
        line: finding.cause.line,
        side: finding.cause.side,
        body: findingText(finding),
    }));

function findingText({ severity, title, trigger, actual, expected, assumes }: Finding): Markdown {
    const parts = [
        markdown`**${severity}: ${withoutLinks(title)}**`,
        markdown`**When:** ${withoutLinks(trigger)}`,
        markdown`**What happens:** ${withoutLinks(actual)}`,
        markdown`**Expected:** ${withoutLinks(expected)}`,
        ...(assumes ? [markdown`**Assumes:** ${withoutLinks(assumes)}`] : []),
    ];
    return Markdown.join(parts, "\n\n");
}

const withoutLinks = (text: string) =>
    text
        .replace(
            /\](?=[([])|:(?=\/\/)|(?<![a-z0-9])www(?=\.)|[\\/#](?=\S)|(?<=\w)-(?=\S)/gi,
            "$&\u200b",
        )
        .replace(/[0-9a-f]{6}(?=[0-9a-f])/gi, "$&\u200b")
        .replace(/\$/g, "\u200b$&\u200b");

export const checkOnlyText = (headSha: string): Markdown =>
    markdown`**Sleuth** checked only the dependencies of this pull request, at commit ${headSha}. The code was not reviewed.`;

function fileLine(file: ReviewedFile): Markdown {
    const { path, status, previousPath, unread, skipped } = file;
    const change = previousPath ? markdown`${status} from ${Markdown.code(previousPath)}` : status;
    const note = unread
        ? UNREAD[unread]
        : skipped
          ? SKIPPED[skipped]
          : isUnchanged(file)
            ? markdown`: no changed lines, not read`
            : "";
    return markdown`- ${Markdown.code(path)} (${change})${note}`;
}
