import {
    type GitHubClient,
    GitHubError,
    type PullRequestRef,
} from "@/worker/github/github-client.ts";
import { reviewUrl } from "@/worker/github/github-links.ts";
import { type Markdown, markdown } from "@/worker/lib/markdown.ts";
import type { Run } from "./runs.ts";

type Known = {
    marker: string;
    id?: number | undefined;
    text?: string;
};

export type Status = { text: Markdown; onlyIfPosted?: true };

const MESSAGES = {
    waiting: markdown`
**Quota exhausted.** Today's AI quota is used up. This review will start automatically when the daily quota resets.
    `,
    paused: markdown`
**Quota exhausted.** This review is paused and will continue automatically when the daily quota resets.
    `,
    tooLarge: markdown`
**Review failed.** This pull request is too large for the current plan.
    `,
    failed: markdown`
**Review failed.** Comment \`@sleuth review\` to try again.
    `,
    nothingToPost: markdown`
**Finished.** The latest check had nothing to report.
    `,
    cancelled: markdown`
**Review cancelled.** Nothing is waiting to run.
    `,
};

export function statusOf({ kind, headSha, progress }: Run, ref: PullRequestRef): Status | null {
    switch (progress.status) {
        case "waiting":
            return progress.for === "quota" ? { text: MESSAGES.waiting } : null;
        case "running":
            return progress.pausedUntil === undefined ? null : { text: MESSAGES.paused };
        case "failed":
            return {
                text: progress.reason === "too large" ? MESSAGES.tooLarge : MESSAGES.failed,
            };
        case "published": {
            const link = reviewUrl(ref, progress.reviewId);
            const text =
                kind === "review"
                    ? markdown`**Review finished.** Commit ${headSha}: ${link}`
                    : markdown`**Dependency check finished.** The code was not reviewed. Commit ${headSha}: ${link}`;
            return { text, onlyIfPosted: true };
        }
        case "nothing to post":
            return { text: MESSAGES.nothingToPost, onlyIfPosted: true };
        case "cancelled":
            return { text: MESSAGES.cancelled, onlyIfPosted: true };
        case "outdated":
            return null;
    }
}

export class StatusComment {
    readonly #kv: SyncKvStorage;

    constructor(kv: SyncKvStorage) {
        this.#kv = kv;
    }

    isWorth({ onlyIfPosted }: Status): boolean {
        return !onlyIfPosted || this.#known() !== undefined;
    }

    async update(
        status: Status,
        connect: () => Promise<GitHubClient>,
        isWanted: () => boolean,
    ): Promise<"done" | "deleted"> {
        const { text, onlyIfPosted } = status;
        const known = this.#known();
        if (known?.text === text.text || !this.isWorth(status)) return "done";
        const marker = known?.marker ?? crypto.randomUUID();
        this.#keep({ marker, id: known?.id });

        const github = await connect();
        let id = known?.id ?? (await github.findComment("status", marker));
        if (!isWanted()) return "done";
        if (id === null) {
            if (onlyIfPosted) return "done";
            id = await github.comment("status", marker, text);
        } else {
            try {
                await github.editComment(id, "status", marker, text);
            } catch (error) {
                const isGone =
                    error instanceof GitHubError && [404, 410].includes(error.status ?? 0);
                if (!isGone || this.#known()?.marker !== marker) throw error;
                this.#kv.delete("status");
                return "deleted";
            }
        }
        if (this.#known()?.marker === marker) this.#keep({ marker, id, text: text.text });
        return "done";
    }

    #known(): Known | undefined {
        return this.#kv.get<Known>("status");
    }

    #keep(known: Known): void {
        this.#kv.put("status", known);
    }
}
