import { DurableObject, exports } from "cloudflare:workers";
import {
    type CancelReason,
    type Conversation,
    type FailureReason,
    type ListedReview,
    type NewQuestion,
    type QuestionRefusal,
    type Review,
    type ReviewStatus,
    type RunKind,
    type SkipReason,
    type Stage,
} from "@/shared/api.ts";
import {
    type Account,
    GitHubClient,
    GitHubError,
    type PullRequestRef,
    type Snapshot,
} from "@/worker/github/github-client.ts";
import { pullUrl, reviewUrl } from "@/worker/github/github-links.ts";
import { markdown } from "@/worker/lib/markdown.ts";
import { Answers } from "@/worker/questions/answers.ts";
import { type Asker, shownQuestion } from "@/worker/questions/questions.ts";
import { countSeverities } from "@/worker/review/findings.ts";
import { askForTurn } from "@/worker/review/model.ts";
import type { Counted } from "@/worker/review/outside-requests.ts";
import {
    finishedReview,
    shownBranch,
    shownDependencies,
    summaryOf,
    visible,
} from "@/worker/review/review-view.ts";
import { type EarlierFinding, earlierFindings } from "@/worker/review/tracking.ts";
import { dailyLimit, type Turn } from "./daily-limit.ts";
import { LiveConnections, type Viewer } from "./live-connections.ts";
import {
    covers,
    hasPlace,
    isActive,
    type Outcome,
    type Progress,
    type Results,
    type ReviewedRun,
    type Run,
    Runs,
} from "./runs.ts";
import { type Status, statusOf, StatusComment } from "./status-comment.ts";
import { RETRY_MS, type Task, TaskQueue } from "./tasks.ts";

export type Received = "handled" | "repeated" | "not installed" | "outdated";

export type Work =
    | { kind: "start"; runId: string }
    | { kind: "refresh"; runId?: string }
    | { kind: "watch"; runId: string }
    | { kind: "status" }
    | { kind: "command"; commenter: Account }
    | { kind: "stop"; runId: string }
    | { kind: "list" }
    | { kind: "answer"; findingId: string; questionId: string; userId: number }
    | { kind: "viewers" }
    | { kind: "look" }
    | { kind: "expire" }
    | { kind: "discard"; runIds: string[]; mayStillAppear: boolean }
    | { kind: "give up place"; runId: string }
    | { kind: "tidy" }
    | {
          kind: "leave";
          ownerId: number;
          repositoryId: number;
          number: number;
          admission: string;
      };

const QUIET_MS = 2 * 60_000;
const HOUR_MS = 60 * 60_000;
const WATCH_MS = 5 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const KEEP_CLOSED_MS = 30 * DAY_MS;
const LOOK_MS = 30 * DAY_MS;
const KEEP_DELIVERY_MS = 7 * DAY_MS;
const NEVER_GIVEN_UP = ["list", "expire", "discard", "leave", "give up place", "watch", "viewers"];
const STATUS_RETRIES = 24;
const COMMAND_RETRIES = 72;
const MAX_UNCERTAIN = 3;
const MAX_DISCARDED = 100;

export class PullRequest extends DurableObject<Env> {
    readonly #kv = this.ctx.storage.kv;
    readonly #tasks = new TaskQueue<Work>(this.ctx.storage);
    readonly #runs = new Runs(this.#kv, ({ runId, leavesLine }) => {
        if (leavesLine) this.#tasks.add({ kind: "give up place", runId });
        this.#listLater();
        this.#statusLater();
    });
    readonly #connections = new LiveConnections(this.ctx);
    readonly #statusComment = new StatusComment(this.#kv);
    readonly #answers = new Answers(this.env, this.#kv, this.#tasks, {
        ref: () => this.#kv.get<PullRequestRef>("ref")!,
        finding: (runId, findingId) => this.#foundIn(runId, findingId),
        mayAsk: (userId) => this.#mayAsk(userId),
        logged: () => this.#logged(),
        changed: () => this.#questionsChanged(),
    });

    async changed(
        deliveryId: string,
        ref: PullRequestRef,
        latest: Snapshot,
        formerBase?: string,
    ): Promise<Received> {
        if (!latest.open && !this.#kv.get("latest")) return "handled";
        return this.#receive(deliveryId, ref, latest.updatedAt, (suspended) => {
            const known = this.#kv.get<Snapshot>("latest");
            if (!known && !latest.open) return;
            if (formerBase !== undefined) this.#runs.nameBase(formerBase, latest.updatedAt);
            if (known && latest.updatedAt <= known.updatedAt && differs(latest, known)) {
                this.#tasks.add({ kind: "refresh" });
                return;
            }
            this.#learnUnlessOlder(latest);
            if (!suspended) this.#plan();
        });
    }

    async commanded(
        deliveryId: string,
        ref: PullRequestRef,
        at: number,
        commenter: Account,
    ): Promise<Received> {
        return this.#receive(deliveryId, ref, at, (suspended) => {
            if (suspended) return;
            for (const task of this.#tasks.all()) {
                if (task.kind === "command" && task.commenter.id === commenter.id)
                    this.#tasks.remove(task.id);
            }
            this.#tasks.add({ kind: "command", commenter });
        });
    }

    async #receive(
        deliveryId: string,
        ref: PullRequestRef,
        at: number,
        handle: (suspended: boolean) => void,
    ): Promise<Received> {
        const key = `delivery:${deliveryId}`;
        if (this.#kv.get(key)) return "repeated";
        const held = this.#kv.get<PullRequestRef>("ref");
        const known = this.#kv.get<Snapshot>("latest");
        if (held && known && held.installationId !== ref.installationId && at < known.updatedAt) {
            return "outdated";
        }
        const owner = installation(ref.repository.ownerId);
        let admitted = await owner.admit(ref, at);
        const leaving = this.#tasks
            .all()
            .find((task) => task.kind === "leave" && task.admission === admitted?.admission);
        if (leaving?.kind === "leave") {
            await this.#leave(leaving);
            admitted = await owner.admit(ref, at);
        }
        if (!admitted) return "not installed";

        let received: Received = "handled";
        await this.#tasks.store(() => {
            if (this.#kv.get(key)) return void (received = "repeated");
            if (this.#kv.get("admission") !== admitted.admission) {
                const before = this.#kv.get<PullRequestRef>("ref")?.repository.ownerId;
                this.#erase({ leave: before !== ref.repository.ownerId });
            }
            this.#kv.put("admission", admitted.admission);
            if (at >= (this.#kv.get<number>("refAt") ?? 0)) {
                this.#kv.put("ref", ref);
                this.#kv.put("refAt", at);
            }
            this.#kv.put(key, Date.now());
            if (!this.#tasks.all().some(({ kind }) => kind === "tidy"))
                this.#tasks.add({ kind: "tidy" }, KEEP_DELIVERY_MS);
            handle(admitted.suspended);
        });
        await this.#settle();
        return received;
    }

    async erase(admission: string): Promise<void> {
        await this.#eraseIf(admission);
        await this.#settle();
    }

    async pause(admission: string): Promise<void> {
        if (this.#kv.get("admission") !== admission) return;
        this.#connections.close();
        await this.#tasks.store(() => {
            const active = this.#runs.active();
            if (active) this.#cancel(active, "suspended");
            this.#answers.stopAll();
        });
    }

    async resume(admission: string): Promise<void> {
        if (this.#kv.get("admission") !== admission) return;
        await this.#tasks.store(() => this.#statusLater());
    }

    override async fetch(request: Request): Promise<Response> {
        const viewer = JSON.parse(request.headers.get("viewer")!) as Viewer;
        if (this.#kv.get("admission") !== request.headers.get("admission")) {
            return new Response(null, { status: 404 });
        }
        const client = this.#connections.open(viewer, this.#version());
        if (!client) return new Response(null, { status: 429 });
        await this.#tasks.store(() => this.#checkViewersLater());
        return new Response(null, { status: 101, webSocket: client });
    }

    override webSocketMessage(socket: WebSocket): void {
        this.#connections.refuseMessage(socket);
    }

    async signedOut(userId: number): Promise<void> {
        this.#connections.close(userId);
    }

    #announce(): void {
        this.#connections.send(this.#version());
    }

    async #checkViewers(): Promise<void> {
        const { repository, number } = this.#kv.get<PullRequestRef>("ref")!;
        const admission = this.#kv.get("admission");
        await this.#connections.check(async (userId) => {
            const access = await installation(repository.ownerId)
                .watch(userId, repository.id, number)
                .catch(() => null);
            return access && access.admission === admission ? access.until : null;
        });
        this.#checkViewersLater();
    }

    #checkViewersLater(): void {
        this.#tasks.removeKinds("viewers");
        const next = this.#connections.nextCheck();
        if (next !== null) this.#tasks.add({ kind: "viewers" }, next - Date.now());
    }

    async isCurrent(runId: string): Promise<boolean> {
        const run = this.#runs.get(runId);
        return run !== undefined && isActive(run);
    }

    async reached(runId: string, stage: Stage): Promise<void> {
        if (this.#runs.reached(runId, stage)) this.#announce();
    }

    async waitForQuota(runId: string): Promise<Turn | { status: "cancelled" }> {
        const active = () => {
            const run = this.#runs.get(runId);
            return run && isActive(run) ? run : null;
        };
        if (!active() || !(await this.#mayRun())) return { status: "cancelled" };
        const run = active();
        if (!run) return { status: "cancelled" };
        let turn: Turn;
        try {
            turn = await this.#askForTurn(runId, {
                paused: true,
                since: run.startedAt ?? Date.now(),
            });
        } finally {
            if (!active())
                await this.#tasks.store(() => this.#tasks.add({ kind: "give up place", runId }));
        }
        const current = active();
        if (!current) return { status: "cancelled" };
        const { progress } = current;
        const wasPaused = progress.status === "running" && progress.pausedUntil !== undefined;
        if (turn.status === "go" && !wasPaused) return turn;
        await this.#tasks.store(() => {
            if (turn.status === "go") {
                this.#runs.resumed(runId);
                this.#tasks.add({ kind: "refresh", runId });
            } else {
                this.#runs.paused(runId, turn.at);
                this.#plan();
            }
        });
        if (!active()) return { status: "cancelled" };
        if (!wasPaused) console.log({ event: "review paused", runId, ...this.#logged() });
        return turn;
    }

    async mayPost(runId: string, results?: Results): Promise<boolean> {
        return this.ctx.storage.transactionSync(() => this.#runs.posting(runId, results));
    }

    async finish(
        runId: string,
        outcome: Outcome,
        results: Results,
    ): Promise<"settled" | "unsettled"> {
        let settled: "settled" | "unsettled" = "settled";
        await this.#tasks.store(() => {
            settled = this.#runs.finish(runId, outcome, results);
            if (settled === "settled") return;
            this.#tasks.removeKinds("watch");
            this.#tasks.add({ kind: "watch", runId });
        });
        return settled;
    }

    #foundPosted(runId: string, reviewId: number, but: string): void {
        this.#runs.foundPosted(runId, reviewId);
        console.warn({
            event: "review published",
            runId,
            ...this.#logged(),
            but,
        });
    }

    async earlierFindings(): Promise<EarlierFinding[]> {
        return earlierFindings(
            this.#runs.published().map(({ id: runId }) => ({
                runId,
                found: this.#runs.findings(runId)?.found ?? [],
            })),
        );
    }

    async review(admission: string): Promise<Review | null> {
        const ref = this.#kv.get<PullRequestRef>("ref");
        const latest = this.#kv.get<Snapshot>("latest");
        const standing = this.#standing();
        if (!ref || !latest || !standing || this.#kv.get("admission") !== admission) return null;
        const { run, kind, state } = standing;
        const { owner, name } = ref.repository;
        const finished = this.#runs.finished(latest);
        const stage = run && state.status === "running" ? this.#runs.stage(run.id) : null;
        return {
            repository: { owner, name },
            number: ref.number,
            title: visible(latest.title),
            url: pullUrl(ref),
            version: this.#version(),
            latest: {
                kind,
                state,
                headSha: run?.headSha ?? latest.headSha,
                base: shownBranch(run ? run.base : latest.base),
                stage,
            },
            finished:
                finished &&
                finishedReview(
                    ref,
                    {
                        ...finished,
                        ...finished.progress,
                        ...this.#runs.review(finished.id)!,
                    },
                    (runId) => this.#runs.review(runId),
                ),
            newerCheck: finished && this.#newerCheck(ref, finished, latest),
        };
    }

    #newerCheck(ref: PullRequestRef, shown: ReviewedRun, latest: Snapshot): Review["newerCheck"] {
        if (shown.kind !== "review" || covers(shown, latest)) return null;
        const checks = this.#runs.published().filter(({ kind }) => kind === "dependency check");
        const check =
            checks.findLast((run) => covers(run, latest)) ??
            checks.findLast(
                (run) =>
                    run.progress.reviewId > shown.progress.reviewId &&
                    (run.headSha !== shown.headSha || run.base !== shown.base),
            );
        const found = check && this.#runs.review(check.id)?.dependencies;
        if (!found) return null;
        const { headSha, base } = check;
        return {
            headSha,
            base: shownBranch(base),
            url: reviewUrl(ref, check.progress.reviewId),
            dependencies: shownDependencies(found),
        };
    }

    async conversation(
        admission: string,
        findingId: string,
        userId: number,
    ): Promise<Conversation | null> {
        const quotaReturnsAt = await dailyLimit().returnsAt();
        const ref = this.#kv.get<PullRequestRef>("ref");
        const isKnown = this.#runs.published().some(({ id }) => this.#foundIn(id, findingId));
        if (!ref || !isKnown || this.#kv.get("admission") !== admission) return null;
        return {
            questions: this.#answers.about(findingId).map((question) => {
                return shownQuestion(ref, question, userId, this.#runs.review(question.runId));
            }),
            quotaReturnsAt,
        };
    }

    async ask(
        admission: string,
        asker: Asker,
        findingId: string,
        question: NewQuestion,
    ): Promise<"asked" | QuestionRefusal | null> {
        return this.#answers.ask(findingId, asker, question, () =>
            this.#kv.get("admission") === admission
                ? this.#runs
                      .published()
                      .find(
                          ({ id, progress }) =>
                              progress.reviewId === question.reviewId &&
                              this.#foundIn(id, findingId),
                      )
                : undefined,
        );
    }

    async #mayAsk(userId: number): Promise<boolean> {
        const { repository, number } = this.#kv.get<PullRequestRef>("ref")!;
        const admission = this.#kv.get("admission");
        return (
            (await installation(repository.ownerId).admissionFor(userId, repository.id, number)) ===
            admission
        );
    }

    #questionsChanged(): void {
        const previous = this.#kv.get<number>("questionsChangedAt") ?? 0;
        this.#kv.put("questionsChangedAt", Math.max(Date.now(), previous + 1));
        this.#announce();
    }

    #foundIn(runId: string, findingId: string) {
        return this.#runs.findings(runId)?.found.find(({ id }) => id === findingId);
    }

    #version(): string {
        const review = `${this.#kv.get<number>("changedAt") ?? 0}.${this.#runs.stagesDone()}`;
        const asked = this.#kv.get<number>("questionsChangedAt");
        return asked === undefined ? review : `${review}/${asked}`;
    }

    async countRequests(runId: string, keys: string[], limit: number): Promise<Counted> {
        return this.#runs.countRequests(runId, keys, limit);
    }

    override async alarm(): Promise<void> {
        await this.#tasks.doNext(
            (task) => this.#do(task),
            (task, error) => this.#retryLater(task, error),
        );
        await this.#settle();
    }

    async #settle(): Promise<void> {
        if (!this.#kv.get("latest") && this.#tasks.all().every(({ kind }) => kind === "tidy")) {
            if (this.#kv.get("admission"))
                this.ctx.storage.transactionSync(() => this.#erase({ leave: true }));
            else return this.ctx.storage.deleteAll();
        }
        await this.#tasks.setAlarm();
    }

    #erase({ leave }: { leave: boolean }): void {
        const { kv, sql } = this.ctx.storage;
        const left = this.#tasks
            .all()
            .filter(({ kind }) => ["discard", "leave", "give up place"].includes(kind));
        const admission = kv.get<string>("admission");
        const ref = kv.get<PullRequestRef>("ref");
        const all = this.#runs.all();
        const runs = all.filter(({ startedAt }) => startedAt !== undefined);
        if (kv.get("latest")) console.log({ event: "data deleted", ...this.#logged() });

        this.#connections.close();
        this.#answers.forget();
        for (const [key] of [...kv.list()]) kv.delete(key);
        sql.exec("PRAGMA defer_foreign_keys = on");
        const tables = sql.exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table'",
        );
        for (const { name } of tables.toArray()) {
            if (!/^(_cf_|sqlite_)/.test(name))
                sql.exec(`DROP TABLE "${name.replaceAll('"', '""')}"`);
        }

        for (const task of left) kv.put(`task:${task.id}`, task);
        for (const { id } of all.filter(hasPlace))
            this.#tasks.add({ kind: "give up place", runId: id });
        const mayStillAppear = ({ progress: { status }, startedAt }: Run) =>
            ["waiting", "cancelled", "failed"].includes(status) &&
            startedAt! + HOUR_MS > Date.now();
        const created = runs.filter((run) => !mayStillAppear(run));
        for (let from = 0; from < created.length; from += MAX_DISCARDED) {
            const runIds = created.slice(from, from + MAX_DISCARDED).map(({ id }) => id);
            this.#tasks.add({ kind: "discard", runIds, mayStillAppear: false });
        }
        for (const { id } of runs.filter(mayStillAppear)) {
            this.#tasks.add({
                kind: "discard",
                runIds: [id],
                mayStillAppear: true,
            });
        }
        if (leave && admission && ref) {
            const { repository, number } = ref;
            const { id: repositoryId, ownerId } = repository;
            this.#tasks.add({
                kind: "leave",
                ownerId,
                repositoryId,
                number,
                admission,
            });
        }
    }

    async #eraseIf(admission: string): Promise<void> {
        if (this.#kv.get("admission") !== admission) return;
        await this.#tasks.store(() => this.#erase({ leave: false }));
    }

    async #discard({ runIds, mayStillAppear, failures }: Task<Work> & { kind: "discard" }) {
        const { errors } = await exports.ReviewWorkflow.deleteBatch(runIds);
        const keepLooking = mayStillAppear && failures < RETRY_MS.length;
        const failed = errors.filter(
            ({ message }) => keepLooking || !message.includes("not_found"),
        );
        if (failed.length > 0)
            throw new Error(`${failed.length} Workflows could not be deleted yet`);
    }

    #retryLater(task: Task<Work>, error: Error): void {
        const { id, kind, failures } = task;
        if (!this.#tasks.has(id)) return;
        console.error({
            event: "task failed",
            kind,
            ...this.#logged(),
            message: error.message,
        });
        if (kind === "answer") return this.#answers.retryLater(task);
        const permanent = error instanceof GitHubError && error.permanent;
        const delay = permanent ? undefined : RETRY_MS[failures];
        if (delay !== undefined) return this.#tasks.retry(task, delay);
        const hourly =
            kind === "status" ? STATUS_RETRIES : kind === "command" ? COMMAND_RETRIES : 0;
        if (!permanent && failures < RETRY_MS.length + hourly)
            return this.#tasks.retry(task, HOUR_MS);
        if (NEVER_GIVEN_UP.includes(kind)) return this.#tasks.retry(task, RETRY_MS.at(-1)!);
        if (kind === "look") return this.#tasks.retry(task, DAY_MS);
        this.#tasks.remove(id);
        if (kind === "command")
            console.error({
                event: "review command given up",
                ...this.#logged(),
            });
        if (kind === "start" && this.#isWaiting(task.runId)) {
            this.#fail(task.runId, "it could not be started");
        }
    }

    async #do(task: Task<Work>): Promise<void> {
        switch (task.kind) {
            case "start":
                return this.#start(task.runId);
            case "refresh":
                return this.#refresh(task.runId);
            case "watch":
                return this.#watch(task.runId);
            case "status":
                return this.#updateStatus(task.id);
            case "command":
                return this.#command(task);
            case "stop":
                return this.#stop(task.runId);
            case "list":
                return this.#list();
            case "answer":
                return this.#answers.step(task);
            case "viewers":
                return this.#checkViewers();
            case "look":
                return this.#look();
            case "expire":
                return this.ctx.storage.transactionSync(() => this.#erase({ leave: true }));
            case "discard":
                return this.#discard(task);
            case "leave":
                return this.#leave(task);
            case "give up place":
                return dailyLimit().leave(task.runId);
            case "tidy":
                return this.#tidy();
        }
    }

    async #leave({
        ownerId,
        repositoryId,
        number,
        admission,
    }: Work & { kind: "leave" }): Promise<void> {
        await installation(ownerId).release(repositoryId, number, admission);
    }

    #tidy(): void {
        let left = false;
        for (const [key, at] of [...this.#kv.list<number | true>({ prefix: "delivery:" })]) {
            if (at === true || at + KEEP_DELIVERY_MS <= Date.now()) this.#kv.delete(key);
            else left = true;
        }
        if (left) this.#tasks.add({ kind: "tidy" }, DAY_MS);
    }

    async #start(runId: string): Promise<void> {
        if (!this.#isWaiting(runId)) return;
        if (!(await this.#mayRun())) return;
        await this.#refresh();
        if (!this.#isWaiting(runId)) return;
        if (this.#runs.get(runId)?.startedAt === undefined) {
            if ((await this.#findEarlierPosts(runId)) === "replaced") return;
            if (!this.#isWaiting(runId)) return;
        }
        if (!(await this.#hasTurn(runId))) return;
        const run = this.#runs.starting(runId);
        if (!run) return;
        const ref = this.#kv.get<PullRequestRef>("ref")!;
        try {
            await exports.ReviewWorkflow.create({
                id: runId,
                params: {
                    pullRequest: ref,
                    headSha: run.headSha,
                    base: run.base,
                    kind: run.kind,
                },
            });
        } catch (error) {
            const created = await exports.ReviewWorkflow.get(runId).catch(() => null);
            if (!created) throw error;
        }
        this.#tasks.add({ kind: "watch", runId }, WATCH_MS);
        console.log({
            event: "run started",
            runId,
            ...this.#logged(),
            kind: run.kind,
        });
        this.#runs.started(runId);
        if (this.#runs.get(runId)?.progress.status === "cancelled") {
            this.#tasks.add({ kind: "stop", runId });
        }
    }

    #isWaiting(runId: string): boolean {
        return this.#runs.get(runId)?.progress.status === "waiting";
    }

    async #mayRun(): Promise<boolean> {
        const { repository, number } = this.#kv.get<PullRequestRef>("ref")!;
        const admission = this.#kv.get<string>("admission")!;
        const standing = await installation(repository.ownerId).standing(
            repository.id,
            number,
            admission,
        );
        if (standing === "gone") await this.#eraseIf(admission);
        if (standing === "suspended") await this.pause(admission);
        return standing === "ok";
    }

    async #askForTurn(runId: string, review: { paused: boolean; since: number }): Promise<Turn> {
        this.#runs.mayHavePlace(runId, true);
        const turn = await askForTurn(this.env, runId, review);
        if (turn.status === "go") this.#runs.mayHavePlace(runId, false);
        return turn;
    }

    async #hasTurn(runId: string): Promise<boolean> {
        const run = this.#runs.get(runId)!;
        if (run.kind !== "review" || run.startedAt !== undefined) return true;
        const since = run.waitingSince ?? Date.now();
        const turn = await this.#askForTurn(runId, { paused: false, since });
        const progress = this.#runs.get(runId)?.progress;
        if (progress?.status !== "waiting") return false;
        if (turn.status === "go") return true;
        const reason = progress.for === "quota" ? "quota" : turn.for;
        this.ctx.storage.transactionSync(() => {
            if (this.#runs.heldBack(runId, { since, reason })) {
                console.log({
                    event: "review waits",
                    runId,
                    ...this.#logged(),
                    for: reason,
                });
            }
            this.#startLater(runId, turn.at - Date.now());
        });
        return false;
    }

    #startLater(runId: string, delayMs: number): void {
        this.#tasks.removeKinds("start");
        this.#tasks.add({ kind: "start", runId }, delayMs);
    }

    async #askGitHub(): Promise<Snapshot> {
        const ref = this.#kv.get<PullRequestRef>("ref")!;
        const github = await GitHubClient.connect(this.env, ref, {
            pull_requests: "read",
        });
        return github.pullRequest();
    }

    async #look(): Promise<void> {
        const latest = await this.#askGitHub();
        this.ctx.storage.transactionSync(() => {
            if (!this.#kv.get("latest")) return;
            this.#learnUnlessOlder(latest);
            this.#age();
        });
    }

    async #refresh(runId?: string): Promise<void> {
        const latest = await this.#askGitHub();
        this.ctx.storage.transactionSync(() => {
            if (runId && this.#runs.active()?.id !== runId) return;
            if (!this.#kv.get("latest")) return;
            this.#learnUnlessOlder(latest);
            this.#plan();
        });
    }

    async #command({ id, commenter }: Task<Work> & { kind: "command" }): Promise<void> {
        const ref = this.#kv.get<PullRequestRef>("ref")!;
        const github = await GitHubClient.connect(this.env, ref, {
            metadata: "read",
            pull_requests: "read",
        });
        if (!(await github.canWrite(commenter))) {
            console.warn({
                event: "review command refused",
                ...this.#logged(),
            });
            return;
        }

        const latest = await github.pullRequest();
        await this.#noticeDeadRun();
        if (!this.#tasks.has(id)) return;
        if (!latest.open && !this.#kv.get("latest")) return;
        const reviewed = this.ctx.storage.transactionSync(() => {
            this.#learnUnlessOlder(latest);
            return this.#planOnCommand();
        });
        if (!reviewed) return;

        const writer = await GitHubClient.connect(this.env, ref, {
            pull_requests: "write",
        });
        if ((await writer.findComment("reply", id)) !== null || !this.#tasks.has(id)) return;
        await writer.comment("reply", id, reviewedReply(ref, reviewed));
    }

    async #stop(runId: string): Promise<void> {
        if (await howEnded(runId)) return;
        await (await exports.ReviewWorkflow.get(runId)).terminate();
    }

    async #noticeDeadRun(): Promise<void> {
        const running = this.#runs.active();
        if (running?.progress.status !== "running") return;
        const { ended } = running;
        const ending = ended ? "it ended while posting" : await howEnded(running.id);
        if (!ending) return;
        const { id: runId, posting } = running;
        const reviewId = posting ? await this.#findReview(runId) : null;
        if (this.#runs.active()?.id !== runId) return;
        if (reviewId === null) this.#fail(runId, ending, ended);
        else this.#foundPosted(runId, reviewId, ending);
    }

    async #findEarlierPosts(waitingId: string): Promise<"replaced" | "none"> {
        const uncertain = this.#runs.uncertain().slice(0, MAX_UNCERTAIN);
        for (const { id } of uncertain) {
            const reviewId = await this.#findReview(id);
            const run = this.#runs.get(id);
            if (!run || run.progress.status === "published") continue;
            if (reviewId !== null) this.#foundPosted(id, reviewId, "it was found late");
            else this.#runs.notPosted(id);
        }
        const latest = this.#kv.get<Snapshot>("latest");
        const waiting = this.#runs.get(waitingId);
        const found = uncertain
            .flatMap(({ id }) => this.#runs.get(id) ?? [])
            .find(
                (run) =>
                    run.progress.status === "published" &&
                    (run.kind === "review" || run.kind === waiting?.kind) &&
                    latest &&
                    covers(run, latest),
            );
        if (!found) return "none";
        const isReplaced = this.ctx.storage.transactionSync(() =>
            this.#runs.replace(waitingId, found.id),
        );
        return isReplaced ? "replaced" : "none";
    }

    async #findReview(runId: string): Promise<number | null> {
        const ref = this.#kv.get<PullRequestRef>("ref")!;
        const github = await GitHubClient.connect(this.env, ref, {
            pull_requests: "read",
        });
        return github.findReview(runId);
    }

    async #watch(runId: string): Promise<void> {
        if (this.#runs.active()?.id === runId) await this.#noticeDeadRun();
        const run = this.#runs.active();
        if (run?.id !== runId) return;
        const pausedUntil =
            run.progress.status === "running" ? run.progress.pausedUntil : undefined;
        const asleep = Math.max(0, (pausedUntil ?? 0) - Date.now());
        this.#tasks.add({ kind: "watch", runId }, asleep + WATCH_MS);
    }

    #fail(runId: string, why: string, reason: FailureReason = "error"): void {
        this.#runs.fail(runId, reason);
        console.error({
            event: "review failed",
            runId,
            ...this.#logged(),
            reason,
            why,
        });
    }

    #statusLater(): void {
        const status = this.#status();
        if (!status || !this.#statusComment.isWorth(status)) return;
        this.#tasks.removeKinds("status");
        this.#tasks.add({ kind: "status" });
    }

    #status(): Status | null {
        const run = this.#runs.current();
        return run ? statusOf(run, this.#kv.get<PullRequestRef>("ref")!) : null;
    }

    async #updateStatus(taskId: string): Promise<void> {
        const ref = this.#kv.get<PullRequestRef>("ref");
        const status = this.#status();
        if (!ref || !status) return;
        const result = await this.#statusComment.update(
            status,
            () => GitHubClient.connect(this.env, ref, { pull_requests: "write" }),
            () => this.#tasks.has(taskId),
        );
        if (result === "deleted") this.#statusLater();
    }

    #learnUnlessOlder(latest: Snapshot): void {
        const known = this.#kv.get<Snapshot>("latest");
        if (!known || latest.updatedAt >= known.updatedAt) this.#learn(latest);
    }

    #learn(snapshot: Snapshot): void {
        const formerBase = this.#kv.get<Snapshot>("latest")?.base;
        if (formerBase !== undefined && formerBase !== snapshot.base)
            this.#runs.nameBase(formerBase);
        const { title, headSha, base, open, draft, fork, openedByBot, updatedAt, closedAt } =
            snapshot;
        const latest = {
            title,
            headSha,
            base,
            open,
            draft,
            fork,
            openedByBot,
            updatedAt,
            closedAt,
        };
        this.#kv.put("latest", latest);
        this.#age();
        this.#listLater();
        const active = this.#runs.active();
        if (!active) return;
        if (!latest.open) this.#cancel(active, "closed");
        else if (active.headSha !== latest.headSha) this.#cancel(active, "new commit");
        else if (!covers(active, latest)) this.#cancel(active, "new base");
    }

    #age(): void {
        const { open, closedAt, updatedAt } = this.#kv.get<Snapshot>("latest")!;
        this.#tasks.removeKinds("look", "expire");
        if (open) this.#tasks.add({ kind: "look" }, LOOK_MS);
        else {
            this.#tasks.add(
                { kind: "expire" },
                (closedAt ?? updatedAt) + KEEP_CLOSED_MS - Date.now(),
            );
        }
    }

    #plan(): void {
        const latest = this.#kv.get<Snapshot>("latest")!;
        if (!latest.open || this.#runs.complete(latest)) return;

        const active = this.#runs.active();
        const skipped = skipReason(latest);
        if (!skipped) {
            if (!active) this.#addRun(latest.openedByBot ? "dependency check" : "review");
            return;
        }
        if (active) {
            const { progress, onCommand } = active;
            const isUnderWay = progress.status === "running" && progress.pausedUntil === undefined;
            if (isUnderWay || (onCommand && skipped === "draft")) return;
            this.#cancel(active, skipped);
        }
        this.#kv.put("skipped", skipped);
        this.#listLater();
        console.log({
            event: "pull request skipped",
            ...this.#logged(),
            reason: skipped,
        });
    }

    #planOnCommand(): ReviewedRun | undefined {
        const latest = this.#kv.get<Snapshot>("latest")!;
        if (!latest.open || latest.fork) return void this.#plan();
        const reviewed = this.#runs
            .published()
            .findLast((run) => run.kind === "review" && covers(run, latest));
        if (reviewed) return reviewed;

        const active = this.#runs.active();
        if (active?.kind === "review") {
            if (active.progress.status === "waiting") {
                this.#runs.askedFor(active.id);
                this.#startLater(active.id, 0);
            }
            return;
        }
        if (active) this.#cancel(active, "replaced by a review");
        this.#addRun("review", { onCommand: true });
    }

    #addRun(kind: RunKind, { onCommand = false } = {}): void {
        const { headSha, base } = this.#kv.get<Snapshot>("latest")!;
        const id = this.#runs.add({ kind, headSha, base, onCommand });
        this.#kv.delete("skipped");
        this.#startLater(id, onCommand ? 0 : QUIET_MS);
    }

    #listLater(): void {
        this.#tasks.removeKinds("list");
        const previous = this.#kv.get<number>("changedAt") ?? 0;
        this.#kv.put("changedAt", Math.max(Date.now(), previous + 1));
        this.#tasks.add({ kind: "list" });
        this.#announce();
    }

    async #list(): Promise<void> {
        const ref = this.#kv.get<PullRequestRef>("ref");
        const admission = this.#kv.get<string>("admission");
        if (!ref || !admission) return;
        const { installationId, repository, number } = ref;
        const shown = this.#shown();
        if (!shown) return;
        const { title } = this.#kv.get<Snapshot>("latest")!;
        const starts = this.#runs.all().map(({ startedAt }) => startedAt ?? 0);
        const changedAt = this.#kv.get<number>("changedAt")!;
        const recorded = await installation(repository.ownerId).record({
            ...shown,
            admission,
            installationId,
            repository,
            number,
            title,
            lastRunAt: Math.max(0, ...starts) || null,
            changedAt,
        });
        if (recorded === "gone") await this.#eraseIf(admission);
    }

    #shown():
        | Pick<
              ListedReview,
              "kind" | "state" | "findingCount" | "severities" | "filesRead" | "dependencies"
          >
        | undefined {
        const standing = this.#standing();
        if (!standing) return;
        const { run, kind, state } = standing;
        if (run?.progress.status !== "published") {
            return {
                kind,
                state,
                findingCount: null,
                severities: null,
                filesRead: null,
                dependencies: null,
            };
        }
        const { findingCount = null } = run.progress;
        const { findings, dependencies, read } = this.#runs.review(run.id)!;
        return {
            kind,
            state,
            findingCount,
            severities: findingCount && findings ? countSeverities(findings.found) : null,
            filesRead: kind === "review" && read ? read.read : null,
            dependencies: dependencies ? summaryOf(dependencies) : null,
        };
    }

    #standing(): (Pick<ListedReview, "kind" | "state"> & { run?: Run }) | undefined {
        const latest = this.#kv.get<Snapshot>("latest");
        if (!latest) return;
        const skipped = this.#kv.get<SkipReason>("skipped");
        const current = this.#runs.current();
        const relevant = current && (isActive(current) || (!skipped && covers(current, latest)));
        const run = relevant ? current : this.#runs.complete(latest);
        if (!run && skipped) {
            const kind = latest.openedByBot ? "dependency check" : "review";
            return { kind, state: { status: "skipped", reason: skipped } };
        }
        const shown = run ?? current;
        if (!shown) return;
        return {
            run: shown,
            kind: shown.kind,
            state: reviewStatus(shown.progress),
        };
    }

    #cancel(run: Run, reason: CancelReason): void {
        this.#runs.cancel(run.id, reason);
        if (run.progress.status === "running" && !run.posting) {
            this.#tasks.add({ kind: "stop", runId: run.id });
        }
        console.log({
            event: "review cancelled",
            runId: run.id,
            ...this.#logged(),
            reason,
        });
    }

    #logged() {
        const ref = this.#kv.get<PullRequestRef>("ref");
        return ref && { repositoryId: ref.repository.id, number: ref.number };
    }
}

const installation = (ownerId: number) => exports.Installation.getByName(String(ownerId));

async function howEnded(runId: string): Promise<string | null> {
    try {
        const { status, error } = await (await exports.ReviewWorkflow.get(runId)).status();
        if (!["complete", "errored", "terminated"].includes(status)) return null;
        const limit = /exceeded (?:its )?(?:CPU|memory)|too many subrequests/i.exec(
            error?.message ?? "",
        )?.[0];
        return `its Workflow is ${status}${limit ? `: ${limit}` : ""}`;
    } catch (error) {
        if ((error as Error).message.includes("not_found")) return "its Workflow is gone";
        throw error;
    }
}

const reviewedReply = (ref: PullRequestRef, { headSha, progress }: ReviewedRun) =>
    markdown`Commit ${headSha} already has a complete review: ${reviewUrl(ref, progress.reviewId)}`;

function reviewStatus(progress: Progress): ReviewStatus {
    if (progress.status === "published") return { status: "published" };
    if (progress.status !== "running") return progress;
    return {
        status: "running",
        ...(progress.pausedUntil !== undefined && { paused: true }),
    };
}

const differs = (a: Snapshot, b: Snapshot) =>
    a.title !== b.title || !covers(a, b) || a.open !== b.open || a.draft !== b.draft;

function skipReason({ fork, draft }: Snapshot): SkipReason | undefined {
    if (fork) return "fork";
    if (draft) return "draft";
}
