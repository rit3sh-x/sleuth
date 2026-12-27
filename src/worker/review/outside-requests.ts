import { NonRetryableError } from "cloudflare:workflows";
import type { PullRequest } from "@/worker/objects/pull-request.ts";

const ALLOWED = 50;
const SPARE = 4;
const FOR_PUBLISHING = 6;

const LIMITS = {
    reading: ALLOWED - SPARE - FOR_PUBLISHING,
    publishing: ALLOWED - SPARE,
};

export type Counted =
    | { status: "counted"; used: number }
    | { status: "refused"; used: number; repeated: number }
    | { status: "gone" };

const TOO_LARGE = "The review needs more outside requests than one review may make";

export const isTooLarge = (error: unknown): boolean =>
    error instanceof Error && error.message.includes(TOO_LARGE);

export const tooLarge = () => new NonRetryableError(TOO_LARGE);

export interface RequestCounter {
    begin(step: string): void;
    readonly left: number;
    count(requests?: number): Promise<void>;
}

const FOR_QUESTION = 20;

export class QuestionRequests implements RequestCounter {
    #used = 0;

    begin(): void {}

    get left(): number {
        return FOR_QUESTION - this.#used;
    }

    readonly count = async (requests = 1): Promise<void> => {
        if (requests > this.left) throw new Error("The question needs too many outside requests");
        this.#used += requests;
    };
}

export class OutsideRequests implements RequestCounter {
    readonly #state: DurableObjectStub<PullRequest>;
    readonly #runId: string;
    #step = "";
    #made = 0;
    #limit = LIMITS.reading;
    #used = 0;

    constructor(state: DurableObjectStub<PullRequest>, runId: string) {
        this.#state = state;
        this.#runId = runId;
    }

    begin(step: string, purpose: keyof typeof LIMITS = "reading"): void {
        this.#step = step;
        this.#made = 0;
        this.#limit = LIMITS[purpose];
    }

    get left(): number {
        return this.#limit - this.#used;
    }

    readonly count = async (requests = 1): Promise<void> => {
        const keys = Array.from({ length: requests }, () => `${this.#step}/${this.#made++}`);
        const counted = await this.#state.countRequests(this.#runId, keys, this.#limit);
        if (counted.status === "gone") throw new NonRetryableError("The review's data was deleted");
        this.#used = counted.used;
        if (counted.status === "counted") return;
        if (counted.used - counted.repeated + requests <= this.#limit) {
            throw new NonRetryableError("Too many outside requests had to be repeated");
        }
        throw tooLarge();
    };
}
