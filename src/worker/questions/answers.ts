import type { NewQuestion, QuestionRefusal } from "@/shared/api.ts";
import type { PullRequestRef } from "@/worker/github/github-client.ts";
import { dailyLimit } from "@/worker/objects/daily-limit.ts";
import type { Work } from "@/worker/objects/pull-request.ts";
import type { Task, TaskQueue } from "@/worker/objects/tasks.ts";
import type { Finding } from "@/worker/review/findings.ts";
import { QuotaExhausted, workersAi } from "@/worker/review/model.ts";
import { QuestionRequests } from "@/worker/review/outside-requests.ts";
import { prompts } from "@/worker/review/prompts.ts";
import { evidenceTrail } from "@/worker/review/review-view.ts";
import { ReviewedCode } from "@/worker/review/reviewed-code.ts";
import { Answering } from "./answering.ts";
import {
    type Asker,
    hasRoom,
    isLate,
    MAX_ATTEMPTS,
    type Question,
    QuestionBook,
} from "./questions.ts";

type AnswerTask = Task<Work> & { kind: "answer" };

type About = {
    ref(): PullRequestRef;
    finding(runId: string, findingId: string): Finding | undefined;
    mayAsk(userId: number): Promise<boolean>;
    logged(): object | undefined;
    changed(): void;
};

const RETRY_MS = [5_000, 20_000];
const STEP_MS = 90_000;

export class Answers {
    readonly #env: Env;
    readonly #tasks: TaskQueue<Work>;
    readonly #questions: QuestionBook;
    readonly #pullRequest: About;
    readonly #answering = new Map<string, Answering>();

    constructor(env: Env, kv: SyncKvStorage, tasks: TaskQueue<Work>, pullRequest: About) {
        this.#env = env;
        this.#tasks = tasks;
        this.#questions = new QuestionBook(kv);
        this.#pullRequest = pullRequest;
    }

    about(findingId: string): Question[] {
        return this.#questions.about(findingId);
    }

    async ask(
        findingId: string,
        asker: Asker,
        { id, text }: NewQuestion,
        run: () => { id: string; headSha: string } | undefined,
    ): Promise<"asked" | QuestionRefusal | null> {
        if (!run()) return null;
        if (this.#questions.find(findingId, id)) return "asked";
        if ((await dailyLimit().returnsAt()) !== null) return "quota exhausted";
        let result: "asked" | QuestionRefusal | null = "asked";
        await this.#tasks.store(() => {
            const about = run();
            if (!about) return void (result = null);
            if (this.#questions.find(findingId, id)) return;
            if (!hasRoom(this.#waiting(), asker.userId))
                return void (result = "too many questions");
            this.#questions.add(findingId, {
                id,
                asker,
                askedAt: Date.now(),
                runId: about.id,
                headSha: about.headSha,
                text,
                attempts: 0,
                answer: { status: "waiting" },
            });
            this.#tasks.add({
                kind: "answer",
                findingId,
                questionId: id,
                userId: asker.userId,
            });
            this.#pullRequest.changed();
        });
        return result;
    }

    async step(task: AnswerTask): Promise<void> {
        const { findingId, questionId, userId } = task;
        const waiting = () => this.#questions.waiting(findingId, questionId);
        const question = waiting();
        if (!question || isLate(question))
            return this.#tasks.store(() => this.#end(task, "failed"));

        const answering = this.#answering.get(answerKey(task)) ?? this.#begin(task, question);
        if (!answering) return this.#tasks.store(() => this.#end(task, "failed"));
        let answer: Awaited<ReturnType<Answering["next"]>>;
        try {
            answer = await inTime(answering.next(), STEP_MS);
        } catch (error) {
            if (error instanceof TookTooLong) this.#answering.delete(answerKey(task));
            if (!(error instanceof QuotaExhausted)) throw error;
            return this.#tasks.store(() => this.#end(task, "quota exhausted"));
        }
        if (answer === "more") {
            return this.#tasks.store(() => {
                const { kind } = task;
                if (waiting()) this.#tasks.add({ kind, findingId, questionId, userId });
                this.#tasks.remove(task.id);
            });
        }
        const allowed = answer !== "none" && waiting() && (await this.#pullRequest.mayAsk(userId));
        await this.#tasks.store(() => {
            if (answer === "none" || !allowed) return this.#end(task, "failed");
            const { neurons, lookups } = answering;
            if (waiting())
                console.log({
                    event: "question answered",
                    ...this.#pullRequest.logged(),
                    lookups,
                    neurons,
                });
            this.#end(task, { status: "answered", ...answer });
        });
    }

    #begin(
        { findingId, questionId }: { findingId: string; questionId: string },
        { runId, headSha, text, attempts }: Question,
    ): Answering | null {
        const finding = this.#pullRequest.finding(runId, findingId);
        if (attempts >= MAX_ATTEMPTS || !finding) return null;
        this.#questions.change(findingId, questionId, {
            attempts: attempts + 1,
        });
        const ref = this.#pullRequest.ref();
        const earlier = this.#questions.before(findingId, questionId);
        const answering = new Answering(
            { finding, steps: evidenceTrail(finding), earlier, text },
            {
                model: workersAi(this.#env),
                code: new ReviewedCode(this.#env, ref, headSha, new QuestionRequests()),
                prompts,
            },
        );
        this.#answering.set(answerKey({ findingId, questionId }), answering);
        return answering;
    }

    #end(
        { id, findingId, questionId }: AnswerTask,
        end: "failed" | "quota exhausted" | Question["answer"],
    ): void {
        this.#answering.delete(answerKey({ findingId, questionId }));
        this.#tasks.remove(id);
        if (!this.#questions.waiting(findingId, questionId)) return;
        const answer = typeof end === "string" ? { status: end } : end;
        this.#questions.change(findingId, questionId, { answer });
        if (answer.status !== "answered") {
            console.warn({
                event: "question not answered",
                ...this.#pullRequest.logged(),
                reason: answer.status,
            });
        }
        this.#pullRequest.changed();
    }

    retryLater(task: AnswerTask): void {
        const delay = RETRY_MS[task.failures];
        if (delay !== undefined) return this.#tasks.retry(task, delay);
        this.#end(task, "failed");
    }

    stopAll(): void {
        for (const task of this.#waiting()) this.#end(task, "failed");
    }

    forget(): void {
        this.#answering.clear();
    }

    #waiting(): AnswerTask[] {
        return this.#tasks.all().filter((task) => task.kind === "answer");
    }
}

const answerKey = ({ findingId, questionId }: { findingId: string; questionId: string }) =>
    `${findingId}/${questionId}`;

class TookTooLong extends Error {}

async function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TookTooLong("It took too long")), ms);
    });
    try {
        return await Promise.race([work, limit]);
    } finally {
        clearTimeout(timer);
    }
}
