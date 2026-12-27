import { DurableObject, exports } from "cloudflare:workers";
import type { WaitReason } from "@/shared/api.ts";

export type Turn =
    { status: "go"; waited: boolean } | { status: "wait"; at: number; for: WaitReason };

type Usage = {
    day: string;
    used: number;
    spent?: number;
};

type Waiting = {
    paused: boolean;
    since: number;
    askAt: number;
};

const DEFAULT_LIMIT = 10_000;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MARGIN_MS = MINUTE_MS;
const LATE_RESET_MS = HOUR_MS;
const SPACING_MS = 2 * MINUTE_MS;
const LATE_MS = 5 * MINUTE_MS;

export class DailyLimit extends DurableObject<Env> {
    readonly #kv = this.ctx.storage.kv;

    async take(estimate: number): Promise<{ day: string } | null> {
        if (this.#closedUntil() !== null) return null;
        const usage = this.#today();
        this.#kv.put("usage", {
            ...usage,
            used: usage.used + estimate,
        } satisfies Usage);
        await this.#expire();
        return { day: usage.day };
    }

    async settle(day: string, estimate: number, neurons: number): Promise<void> {
        const usage = this.#today();
        if (usage.day !== day) return;
        const used = Math.max(0, usage.used - estimate + neurons);
        const spent = (usage.spent ?? usage.used - estimate) + neurons;
        this.#kv.put("usage", { day, used, spent } satisfies Usage);
        const limit = this.#limit();
        console.log({
            event: "quota used",
            day,
            neurons: Math.round(used),
            limit,
        });
        if (used >= limit) console.warn({ event: "quota exhausted", day, by: "our limit" });
    }

    async refused(): Promise<void> {
        const { day, used, spent = used } = this.#today();
        const reset = Date.parse(day) + DAY_MS + MARGIN_MS;
        const isLate = spent < 1;
        this.#kv.put("closedUntil", isLate ? Math.min(Date.now() + LATE_RESET_MS, reset) : reset);
        await this.#expire();
        console.warn({
            event: "quota exhausted",
            day,
            by: "Cloudflare",
            neurons: Math.round(used),
        });
    }

    async returnsAt(): Promise<number | null> {
        return this.#closedUntil();
    }

    async turn(runId: string, review: { paused: boolean; since: number }): Promise<Turn> {
        const now = Date.now();
        const key = `waiting:${runId}`;
        const waited = this.#kv.get(key) !== undefined;
        const ahead = this.#waiting().filter(
            ([other, waiting]) => other !== key && isBefore([other, waiting], [key, review]),
        ).length;

        const wait = (at: number, reason: WaitReason): Turn => {
            this.#kv.put(key, { ...review, askAt: at } satisfies Waiting);
            return { status: "wait", at, for: reason };
        };
        const closedUntil = this.#closedUntil();
        await this.#expire();
        if (closedUntil !== null) {
            return wait(closedUntil + (review.paused ? 0 : ahead * SPACING_MS), "quota");
        }
        const next = Math.max(now, (this.#kv.get<number>("lastGo") ?? 0) + SPACING_MS);
        if (ahead > 0 || (waited && next > now)) return wait(next + ahead * SPACING_MS, "turn");
        if (waited) {
            this.#kv.delete(key);
            this.#kv.put("lastGo", now);
        }
        return { status: "go", waited };
    }

    async leave(runId: string): Promise<void> {
        this.#kv.delete(`waiting:${runId}`);
    }

    override async alarm(): Promise<void> {
        const isNeeded =
            this.#waiting().length > 0 || this.#kv.get<Usage>("usage")?.day === today();
        if (isNeeded) await this.#expire();
        else await this.ctx.storage.deleteAll();
    }

    async #expire(): Promise<void> {
        if ((await this.ctx.storage.getAlarm()) !== null) return;
        await this.ctx.storage.setAlarm(Date.parse(today()) + DAY_MS + HOUR_MS);
    }

    #closedUntil(): number | null {
        const closedUntil = this.#kv.get<number>("closedUntil") ?? 0;
        if (closedUntil > Date.now()) return closedUntil;
        const { day, used } = this.#today();
        return used >= this.#limit() ? Date.parse(day) + DAY_MS + MARGIN_MS : null;
    }

    #today(): Usage {
        const day = today();
        const usage = this.#kv.get<Usage>("usage");
        return usage?.day === day ? usage : { day, used: 0, spent: 0 };
    }

    #limit(): number {
        const setting = this.env.DAILY_NEURON_LIMIT;
        const limit = Number(setting);
        if (setting && limit >= 0) return limit;
        console.error({
            event: "DAILY_NEURON_LIMIT is not a number",
            using: DEFAULT_LIMIT,
        });
        return DEFAULT_LIMIT;
    }

    #waiting(): [string, Waiting][] {
        const all = [...this.#kv.list<Waiting>({ prefix: "waiting:" })];
        return all.filter(([key, { askAt }]) => {
            const isLate = askAt + LATE_MS < Date.now();
            if (isLate) this.#kv.delete(key);
            return !isLate;
        });
    }
}

export const dailyLimit = () => exports.DailyLimit.getByName("account");

const today = () => new Date().toISOString().slice(0, 10);

type Place = [key: string, review: { paused: boolean; since: number }];

function isBefore([keyA, a]: Place, [keyB, b]: Place): boolean {
    if (a.paused !== b.paused) return a.paused;
    return a.since === b.since ? keyA < keyB : a.since < b.since;
}
