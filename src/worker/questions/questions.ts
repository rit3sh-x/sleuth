import type { ShownAnswer, ShownQuestion } from "@/shared/api.ts";
import type { PullRequestRef } from "@/worker/github/github-client.ts";
import { codeUrl, shownBranch, type StoredReview, visible } from "@/worker/review/review-view.ts";
import type { Answer } from "./read-answer.ts";

export type Asker = { userId: number; username: string };

export type Question = {
    id: string;
    asker: Asker;
    askedAt: number;
    runId: string;
    headSha: string;
    text: string;
    attempts: number;
    answer:
        | { status: "waiting" }
        | ({ status: "answered" } & Answer)
        | { status: "failed" }
        | { status: "quota exhausted" };
};

const MAX_KEPT = 50;
const MAX_OWN_WAITING = 2;
const MAX_WAITING = 5;
const MAX_EARLIER = 6;
const MAX_EARLIER_LENGTH = 1_200;
export const MAX_WAIT_MS = 5 * 60_000;
export const MAX_ATTEMPTS = 2;

export class QuestionBook {
    readonly #kv: SyncKvStorage;

    constructor(kv: SyncKvStorage) {
        this.#kv = kv;
    }

    about(findingId: string): Question[] {
        return this.#kv.get<Question[]>(`questions:${findingId}`) ?? [];
    }

    find(findingId: string, id: string): Question | undefined {
        return this.about(findingId).find((question) => question.id === id);
    }

    waiting(findingId: string, id: string): Question | undefined {
        const question = this.find(findingId, id);
        return question?.answer.status === "waiting" ? question : undefined;
    }

    add(findingId: string, question: Question): void {
        const all = [...this.about(findingId), question];
        const spare = all.length - MAX_KEPT;
        const kept = all.filter(
            ({ answer }, index) => index >= spare || answer.status === "waiting",
        );
        this.#kv.put(`questions:${findingId}`, kept);
    }

    change(findingId: string, id: string, change: Partial<Question>): void {
        const changed = this.about(findingId).map((question) =>
            question.id === id ? { ...question, ...change } : question,
        );
        this.#kv.put(`questions:${findingId}`, changed);
    }

    before(findingId: string, id: string): { text: string; answer: string }[] {
        const all = this.about(findingId);
        return all
            .slice(
                0,
                all.findIndex((question) => question.id === id),
            )
            .flatMap(({ text, answer }) =>
                answer.status === "answered"
                    ? {
                          text,
                          answer: plainText(answer).slice(0, MAX_EARLIER_LENGTH),
                      }
                    : [],
            )
            .slice(-MAX_EARLIER);
    }
}

export const hasRoom = (waiting: { userId: number }[], userId: number): boolean =>
    waiting.length < MAX_WAITING &&
    waiting.filter((other) => other.userId === userId).length < MAX_OWN_WAITING;

export const isLate = ({ askedAt }: Question): boolean => Date.now() >= askedAt + MAX_WAIT_MS;

const plainText = ({ parts }: Answer): string =>
    parts
        .map((part) =>
            "text" in part
                ? part.text
                : "notFound" in part
                  ? part.notFound
                  : `[${part.file}:${part.line}]`,
        )
        .join("");

export function shownQuestion(
    ref: PullRequestRef,
    question: Question,
    userId: number,
    source: StoredReview | undefined,
): ShownQuestion {
    const { id, asker, askedAt, headSha, text } = question;
    return {
        id,
        askedBy: visible(asker.username),
        mine: asker.userId === userId,
        askedAt,
        reviewId: source?.reviewId ?? null,
        headSha,
        base: shownBranch(source?.base),
        text: visible(text),
        answer: shownAnswer(ref, question, source ?? { headSha, read: undefined }),
    };
}

function shownAnswer(
    ref: PullRequestRef,
    question: Question,
    source: Pick<StoredReview, "headSha" | "read">,
): ShownAnswer {
    const { answer } = question;
    if (answer.status === "waiting" && isLate(question)) return { status: "failed" };
    if (answer.status !== "answered") return answer;
    const { parts, notChecked } = answer;
    return {
        status: "answered",
        parts: parts.map((part) => {
            if ("text" in part) return { text: visible(part.text) };
            if ("notFound" in part) return { notFound: visible(part.notFound) };
            const { file, line, step, side } = part;
            const url = codeUrl(ref, { file, line, side, quote: "" }, source);
            return { file: visible(file), line, step, url };
        }),
        notChecked: notChecked && visible(notChecked),
    };
}
