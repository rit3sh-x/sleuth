import {
    type CancelReason,
    type FailureReason,
    type RunKind,
    type Stage,
    STAGES,
    type WaitReason,
} from "@/shared/api.ts";
import type { DependencyCheck } from "@/worker/dependencies/check.ts";
import type { Snapshot } from "@/worker/github/github-client.ts";
import type { Counted } from "@/worker/review/outside-requests.ts";
import type { HowRead, StoredReview } from "@/worker/review/review-view.ts";
import { posted, type ReviewResult } from "@/worker/review/tracking.ts";

export type Outcome =
    | { status: "published"; reviewId: number; findingCount?: number }
    | { status: "nothing to post" }
    | { status: "outdated" }
    | { status: "failed"; reason: FailureReason };

export type Results = {
    dependencies: DependencyCheck | null;
    findings: ReviewResult;
    read?: HowRead;
};

export type Progress =
    | { status: "waiting"; for?: WaitReason }
    | { status: "running"; pausedUntil?: number }
    | { status: "cancelled"; reason: CancelReason }
    | Outcome;

export type Run = {
    id: string;
    kind: RunKind;
    headSha: string;
    base?: string;
    onCommand: boolean;
    startedAt?: number;
    waitingSince?: number;
    mayHavePlace?: boolean;
    posting?: boolean;
    ended?: FailureReason;
    progress: Progress;
};

export type ReviewedRun = Run & {
    progress: Extract<Outcome, { status: "published" }>;
};

type WaitingRun = Run & { progress: { status: "waiting" } };

export type RunChange = {
    runId: string;
    leavesLine: boolean;
};

export class Runs {
    readonly #kv: SyncKvStorage;
    readonly #changed: (change: RunChange) => void;

    constructor(kv: SyncKvStorage, changed: (change: RunChange) => void) {
        this.#kv = kv;
        this.#changed = changed;
    }

    get(id: string): Run | undefined {
        return this.#kv.get<Run>(`run:${id}`);
    }

    all(): Run[] {
        return [...this.#kv.list<Run>({ prefix: "run:" })].map(([, run]) => run);
    }

    current(): Run | undefined {
        return this.get(this.#kv.get<string>("currentRun") ?? "");
    }

    active(): Run | undefined {
        const run = this.current();
        return run && isActive(run) ? run : undefined;
    }

    published(): ReviewedRun[] {
        return this.all()
            .filter((run): run is ReviewedRun => run.progress.status === "published")
            .toSorted((a, b) => a.progress.reviewId - b.progress.reviewId);
    }

    complete(latest: Snapshot): Run | undefined {
        const complete = this.all()
            .filter((run) => covers(run, latest) && isComplete(run))
            .toSorted((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
        return complete.findLast(({ kind }) => kind === "review") ?? complete.at(-1);
    }

    finished(latest: Snapshot): ReviewedRun | null {
        const published = this.published();
        const reviews = published.filter(({ kind }) => kind === "review");
        const shown = reviews.length > 0 ? reviews : published;
        return shown.findLast((run) => covers(run, latest)) ?? shown.at(-1) ?? null;
    }

    uncertain(): Run[] {
        return this.all()
            .filter(
                ({ posting, progress }) =>
                    posting && ["failed", "cancelled"].includes(progress.status),
            )
            .toSorted((a, b) => b.startedAt! - a.startedAt!);
    }

    add(
        run: Pick<Run, "kind" | "headSha" | "onCommand"> & {
            base: string | undefined;
        },
    ): string {
        const id = crypto.randomUUID();
        const { kind, headSha, base, onCommand } = run;
        this.#save({
            id,
            kind,
            headSha,
            base,
            onCommand,
            progress: { status: "waiting" },
        });
        this.#kv.put("currentRun", id);
        return id;
    }

    askedFor(id: string): void {
        const run = this.#waiting(id);
        if (run) this.#save({ ...run, onCommand: true });
    }

    starting(id: string): Run | undefined {
        const run = this.#waiting(id);
        if (!run) return;
        const starting = { ...run, startedAt: run.startedAt ?? Date.now() };
        this.#save(starting);
        return starting;
    }

    started(id: string): void {
        const run = this.#waiting(id);
        if (run) this.#save({ ...run, progress: { status: "running" } });
    }

    heldBack(id: string, { since, reason }: { since: number; reason: WaitReason }): boolean {
        const run = this.#waiting(id);
        if (!run || run.progress.for === reason) return false;
        this.#save({
            ...run,
            waitingSince: since,
            progress: { status: "waiting", for: reason },
        });
        return true;
    }

    paused(id: string, until: number): void {
        const run = this.#active(id);
        if (run)
            this.#save({
                ...run,
                progress: { status: "running", pausedUntil: until },
            });
    }

    resumed(id: string): void {
        const run = this.#active(id);
        if (run) this.#save({ ...run, progress: { status: "running" } });
    }

    mayHavePlace(id: string, value: boolean): void {
        const run = this.get(id);
        if (run) this.#keep({ ...run, mayHavePlace: value });
    }

    posting(id: string, results?: Results): boolean {
        const run = this.#active(id);
        if (!run) return false;
        this.#keep({ ...run, posting: true });
        if (results) this.#keepResults(id, results);
        return true;
    }

    notPosted(id: string): void {
        const run = this.get(id);
        if (run?.progress.status === "failed") this.#keep({ ...run, posting: false });
    }

    finish(id: string, outcome: Outcome, results: Results): "settled" | "unsettled" {
        const run = this.get(id);
        if (!run || (!isActive(run) && outcome.status !== "published")) return "settled";
        if (outcome.status === "failed" && run.posting) {
            this.#keep({ ...run, ended: outcome.reason });
            return "unsettled";
        }
        this.#save({ ...run, progress: outcome });
        this.#keepResults(id, results);
        return "settled";
    }

    foundPosted(id: string, reviewId: number): void {
        const run = this.get(id);
        if (!run) return;
        const findings = this.findings(id);
        if (findings) this.#kv.put(`findings:${id}`, posted(findings, reviewId));
        const isKnown = run.kind === "review" && this.#kv.get(`read:${id}`) !== undefined;
        const findingCount = isKnown ? (findings?.found.length ?? 0) : undefined;
        this.#save({
            ...run,
            progress: { status: "published", reviewId, findingCount },
        });
    }

    fail(id: string, reason: FailureReason): void {
        const run = this.#active(id);
        if (run) this.#save({ ...run, progress: { status: "failed", reason } });
    }

    cancel(id: string, reason: CancelReason): void {
        const run = this.#active(id);
        if (run) this.#save({ ...run, progress: { status: "cancelled", reason } });
    }

    replace(id: string, otherId: string): boolean {
        const run = this.#waiting(id);
        if (!run) return false;
        this.#kv.delete(`run:${id}`);
        this.#kv.put("currentRun", otherId);
        this.#changed({ runId: id, leavesLine: hasPlace(run) });
        return true;
    }

    nameBase(formerBase: string, before = Infinity): void {
        for (const run of this.all()) {
            if (run.base !== undefined || (run.startedAt ?? 0) >= before) continue;
            this.#keep({ ...run, base: formerBase });
        }
    }

    findings(id: string): ReviewResult | undefined {
        return this.#kv.get<ReviewResult>(`findings:${id}`);
    }

    review(id: string): StoredReview | undefined {
        const run = this.get(id);
        return (
            run && {
                headSha: run.headSha,
                base: run.base,
                reviewId: run.progress.status === "published" ? run.progress.reviewId : undefined,
                findings: this.findings(id),
                dependencies: this.#kv.get(`dependencies:${id}`),
                read: this.#kv.get(`read:${id}`),
            }
        );
    }

    reached(id: string, stage: Stage): boolean {
        if (!this.#active(id) || STAGES.indexOf(stage) <= STAGES.indexOf(this.stage(id)))
            return false;
        this.#kv.put("stage", { runId: id, stage });
        return true;
    }

    stage(id: string): Stage {
        const reached = this.#kv.get<{ runId: string; stage: Stage }>("stage");
        return reached?.runId === id ? reached.stage : STAGES[0];
    }

    stagesDone(): number {
        const id = this.#kv.get<string>("currentRun");
        return id === undefined ? 0 : STAGES.indexOf(this.stage(id));
    }

    countRequests(id: string, keys: string[], limit: number): Counted {
        if (!this.get(id)) return { status: "gone" };
        const record = `requests:${id}`;
        const made = this.#kv.get<{ used: number; keys: string[] }>(record) ?? {
            used: 0,
            keys: [],
        };
        const repeated = made.used - made.keys.length;
        if (made.used + keys.length > limit)
            return { status: "refused", used: made.used, repeated };
        const used = made.used + keys.length;
        this.#kv.put(record, {
            used,
            keys: [...new Set([...made.keys, ...keys])],
        });
        return { status: "counted", used };
    }

    #active(id: string): Run | undefined {
        const run = this.get(id);
        return run && isActive(run) ? run : undefined;
    }

    #waiting(id: string): WaitingRun | undefined {
        const run = this.get(id);
        return run?.progress.status === "waiting" ? (run as WaitingRun) : undefined;
    }

    #keep(run: Run): void {
        this.#kv.put(`run:${run.id}`, run);
    }

    #save(run: Run): void {
        const before = this.get(run.id);
        this.#keep(run);
        const leavesLine = before !== undefined && hasPlace(before) && !isActive(run);
        this.#changed({ runId: run.id, leavesLine });
    }

    #keepResults(id: string, { dependencies, findings, read }: Results): void {
        if (read) this.#kv.put(`read:${id}`, read);
        if (dependencies) this.#kv.put(`dependencies:${id}`, dependencies);
        const { found, notFound } = findings;
        if (found.length + notFound.length > 0) this.#kv.put(`findings:${id}`, findings);
    }
}

export const isActive = ({ progress: { status } }: Run) =>
    status === "waiting" || status === "running";

export const hasPlace = (run: Run) => isActive(run) && run.mayHavePlace === true;

const isComplete = ({ progress: { status } }: Run) =>
    status === "published" || status === "nothing to post";

export const covers = (
    run: { headSha: string; base?: string | undefined },
    { headSha, base }: Pick<Snapshot, "headSha" | "base">,
) => run.headSha === headSha && (run.base === base || run.base === undefined || base === undefined);
