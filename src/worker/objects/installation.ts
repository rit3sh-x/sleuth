import { DurableObject, exports } from "cloudflare:workers";
import type { ListedReview, ReviewList } from "@/shared/api.ts";
import { type Access, repositoriesOpenTo } from "@/worker/access/repository-access.ts";
import type { PullRequestRef, Repository } from "@/worker/github/github-client.ts";
import {
    installationState,
    type Listing,
    listRepositories,
} from "@/worker/github/installed-repositories.ts";
import { visible } from "@/worker/review/review-view.ts";
import { RETRY_MS, type Task, TaskQueue } from "./tasks.ts";

type LaterField = "severities" | "filesRead" | "dependencies";

export type ListEntry = Omit<ListedReview, "repository" | LaterField> &
    Partial<Pick<ListedReview, LaterField>> & {
        admission: string;
        installationId: number;
        repository: Repository;
    };

type Pull = {
    admission: string;
    order: number;
    installationId: number;
    eventAt: number;
    entry?: ListEntry;
    watchers?: number[];
};

type Installed = {
    appId: string;
    suspended: boolean;
    toldAt: number;
};

type Work =
    | {
          kind: "erase";
          installationId: number;
          repositoryIds: number[] | null;
          upTo: number;
      }
    | { kind: "erase one"; name: string; admission: string }
    | { kind: "sign out"; userId: number }
    | { kind: "pause" | "resume"; installationId: number; after: string }
    | Check
    | { kind: "tidy" };

type Check = {
    kind: "check";
    installationId: number;
    removal: boolean;
    goneSince?: number;
    listing?: Listing & { known: number[] };
    suspects?: number[];
    putOffSince?: number;
};

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const REMEMBER_MS = MINUTE_MS;
const REMEMBER_FAILURE_MS = 5_000;
const MARK_MS = 7 * DAY_MS;
const LAG_MS = 10 * MINUTE_MS;
const GONE_MS = HOUR_MS;
const PUT_OFF_MS = HOUR_MS;
const BATCH = 100;

export class Installation extends DurableObject<Env> {
    readonly #kv = this.ctx.storage.kv;
    readonly #tasks = new TaskQueue<Work>(this.ctx.storage);
    readonly #access = new Map<
        string,
        { access: Access; until: number; username: string | null }
    >();
    readonly #checking = new Map<number, Promise<unknown>>();

    async admit(
        { installationId, repository, number }: PullRequestRef,
        at: number,
    ): Promise<{ admission: string; suspended: boolean } | null> {
        if (this.#kv.get(endedKey(installationId))) return null;
        if (this.#kv.get(removedKey(installationId, repository.id))) {
            await this.#tasks.store(() => this.#checkWithin(installationId, LAG_MS));
            return null;
        }
        const name = `${repository.id}/${number}`;
        const known = this.#kv.get<Pull>(`pull:${name}`);
        const current = known && !this.#isBeingErased(`pull:${name}`, known) ? known : undefined;
        const installed = this.#kv.get<Installed>(`installed:${installationId}`);
        const suspended = installed?.suspended ?? false;
        if (current?.installationId === installationId) {
            if (at > current.eventAt) this.#kv.put(`pull:${name}`, { ...current, eventAt: at });
            return { admission: current.admission, suspended };
        }
        if (current && at < current.eventAt) return null;
        if (suspended) return null;

        const admission = crypto.randomUUID();
        await this.#tasks.store(() => {
            const order = (this.#kv.get<number>("order") ?? 0) + 1;
            this.#kv.put("order", order);
            this.#kv.put(`pull:${name}`, {
                admission,
                order,
                installationId,
                eventAt: at,
            } satisfies Pull);
            if (known)
                this.#tasks.add({
                    kind: "erase one",
                    name,
                    admission: known.admission,
                });
            if (!installed) this.#put(installationId, { suspended: false, toldAt: 0 });
            this.#checkWithin(installationId, DAY_MS);
            this.#checkOthers(installationId);
        });
        return { admission, suspended: false };
    }

    async standing(
        repositoryId: number,
        number: number,
        admission: string,
    ): Promise<"ok" | "suspended" | "gone"> {
        const pull = this.#pull(`pull:${repositoryId}/${number}`, admission);
        if (!pull) return "gone";
        return this.#isSuspended(pull.installationId) ? "suspended" : "ok";
    }

    async record(entry: ListEntry): Promise<"recorded" | "gone"> {
        const key = `pull:${entry.repository.id}/${entry.number}`;
        const pull = this.#pull(key, entry.admission);
        if (!pull) return "gone";
        if (!pull.entry || entry.changedAt > pull.entry.changedAt)
            this.#kv.put(key, { ...pull, entry });
        return "recorded";
    }

    async release(repositoryId: number, number: number, admission: string): Promise<void> {
        const key = `pull:${repositoryId}/${number}`;
        if (this.#kv.get<Pull>(key)?.admission === admission) this.#kv.delete(key);
        await this.#settle();
    }

    async installed(installationId: number): Promise<void> {
        await this.#tasks.store(() => this.#checkOthers(installationId));
        await this.#settle();
    }

    async uninstalled(installationId: number): Promise<void> {
        if (this.#kv.get(endedKey(installationId))) return;
        await this.#tasks.store(() => this.#end(installationId));
    }

    async repositoriesRemoved(deliveryId: string, installationId: number, ids: number[]) {
        await this.#once(deliveryId, installationId, () => {
            if (ids.length === 0) return this.#checkWithin(installationId, 0, { removal: true });
            this.#remove(installationId, ids);
            this.#checkWithin(installationId, LAG_MS, { isNews: true });
        });
    }

    async repositoriesAdded(deliveryId: string, installationId: number, ids: number[]) {
        await this.#once(deliveryId, installationId, () => {
            for (const id of ids) this.#kv.delete(removedKey(installationId, id));
            if (this.#checkOf(installationId))
                this.#checkWithin(installationId, LAG_MS, { isNews: true });
        });
    }

    async suspended(deliveryId: string, installationId: number, suspended: boolean, at: number) {
        await this.#once(deliveryId, installationId, () => {
            const known = this.#kv.get<Installed>(`installed:${installationId}`);
            if (known && at < known.toldAt) return;
            this.#setSuspended(installationId, suspended, at);
            this.#checkWithin(installationId, LAG_MS, { isNews: true });
        });
    }

    async reviewsFor(userId: number): Promise<ReviewList> {
        const ids = new Set(this.#entries().map((entry) => entry.repository.id));
        const access = await this.#checkAccess(userId, [...ids]);
        return {
            reviews: this.#entries()
                .filter((entry) => access.get(entry.repository.id) === "open")
                .map(listed),
            incomplete: [...access.values()].includes("unknown"),
        };
    }

    async admissionFor(
        userId: number,
        repositoryId: number,
        number: number,
    ): Promise<string | null> {
        if (!(await this.canOpen(userId, repositoryId))) return null;
        return this.#entry(repositoryId, number)?.admission ?? null;
    }

    async askerFor(
        userId: number,
        repositoryId: number,
        number: number,
    ): Promise<{ admission: string; username: string } | null> {
        const admission = await this.admissionFor(userId, repositoryId, number);
        const username = this.#access.get(`${userId}/${repositoryId}`)?.username;
        return admission && username ? { admission, username } : null;
    }

    async watch(
        userId: number,
        repositoryId: number,
        number: number,
    ): Promise<{ admission: string; until: number } | null> {
        const admission = await this.admissionFor(userId, repositoryId, number);
        const until = this.#access.get(`${userId}/${repositoryId}`)?.until;
        if (admission === null || until === undefined) return null;
        const key = `pull:${repositoryId}/${number}`;
        const pull = this.#kv.get<Pull>(key)!;
        const { watchers = [] } = pull;
        if (!watchers.includes(userId))
            this.#kv.put(key, { ...pull, watchers: [...watchers, userId] });
        return { admission, until };
    }

    async signedOut(userId: number): Promise<void> {
        if (!this.#pulls().some(([, { watchers }]) => watchers?.includes(userId))) return;
        await this.#tasks.store(() => {
            for (const task of this.#tasks.all()) {
                if (task.kind === "sign out" && task.userId === userId) this.#tasks.remove(task.id);
            }
            this.#tasks.add({ kind: "sign out", userId });
        });
    }

    async canOpen(userId: number, repositoryId: number): Promise<boolean> {
        const isShown = () => this.#entries().some((entry) => entry.repository.id === repositoryId);
        if (!isShown()) return false;
        const access = await this.#checkAccess(userId, [repositoryId]);
        return access.get(repositoryId) === "open" && isShown();
    }

    async #checkAccess(userId: number, repositoryIds: number[]): Promise<Map<number, Access>> {
        const before = this.#checking.get(userId) ?? Promise.resolve();
        const check = before.catch(() => {}).then(() => this.#askAccess(userId, repositoryIds));
        this.#checking.set(userId, check);
        try {
            return await check;
        } finally {
            if (this.#checking.get(userId) === check) this.#checking.delete(userId);
        }
    }

    async #askAccess(userId: number, repositoryIds: number[]): Promise<Map<number, Access>> {
        const now = Date.now();
        for (const [key, { until }] of this.#access) if (until <= now) this.#access.delete(key);
        const answers = new Map<number, Access>();
        for (const id of repositoryIds) {
            const known = this.#access.get(`${userId}/${id}`);
            if (known) answers.set(id, known.access);
        }

        const unknown = repositoryIds.filter((id) => !answers.has(id));
        const installationId = this.#entries()[0]?.installationId;
        if (unknown.length === 0 || installationId === undefined) return answers;
        const asked = await repositoriesOpenTo(this.env, installationId, userId, unknown);
        for (const [id, access] of asked.answers) {
            answers.set(id, access);
            if (access === "unknown" && !asked.failed) continue;
            const until = now + (access === "unknown" ? REMEMBER_FAILURE_MS : REMEMBER_MS);
            this.#access.set(`${userId}/${id}`, {
                access,
                until,
                username: asked.username,
            });
        }
        return answers;
    }

    override async alarm(): Promise<void> {
        await this.#tasks.doNext(
            (task) => this.#do(task),
            (task, error) => this.#retryLater(task, error),
        );
        await this.#settle();
    }

    async #do(task: Task<Work>): Promise<void> {
        switch (task.kind) {
            case "erase":
                return this.#erase(task);
            case "erase one":
                return exports.PullRequest.getByName(task.name).erase(task.admission);
            case "sign out":
                return this.#signOut(task.userId);
            case "pause":
            case "resume":
                return this.#pauseOrResume(task);
            case "check":
                return this.#check(task);
            case "tidy":
                return this.#tidy();
        }
    }

    #retryLater(task: Task<Work>, error: Error): void {
        if (!this.#tasks.has(task.id)) return;
        const { kind, failures } = task;
        console.error({ event: "task failed", kind, message: error.message });
        if (kind === "check") {
            const { listing: _, ...rest } = task;
            return this.#tasks.retry(rest, RETRY_MS[failures] ?? DAY_MS);
        }
        this.#tasks.retry(task, RETRY_MS[failures] ?? RETRY_MS.at(-1)!);
    }

    async #erase(task: Task<Work> & { kind: "erase" }): Promise<void> {
        const covered = this.#pulls().filter(([key, pull]) => covers(task, key, pull));
        const batch = covered.slice(0, BATCH);
        const results = await Promise.allSettled(
            batch.map(async ([key, { admission }]) => {
                await exports.PullRequest.getByName(key.slice("pull:".length)).erase(admission);
                if (this.#kv.get<Pull>(key)?.admission === admission) this.#kv.delete(key);
            }),
        );
        const failed = results.filter(({ status }) => status === "rejected").length;
        if (failed > 0 && failed === batch.length) {
            throw new Error(`${failed} pull requests could not be deleted yet`);
        }
        if (covered.length > batch.length - failed) {
            const { kind, installationId, repositoryIds, upTo } = task;
            this.#tasks.add({ kind, installationId, repositoryIds, upTo });
        }
    }

    async #signOut(userId: number): Promise<void> {
        const watched = this.#pulls().filter(([, { watchers }]) => watchers?.includes(userId));
        for (const [key] of watched) {
            await exports.PullRequest.getByName(key.slice("pull:".length)).signedOut(userId);
            const pull = this.#kv.get<Pull>(key);
            const watchers = pull?.watchers?.filter((id) => id !== userId);
            if (pull) this.#kv.put(key, { ...pull, watchers });
        }
    }

    async #pauseOrResume(task: Work & { kind: "pause" | "resume" }): Promise<void> {
        const { kind, installationId, after } = task;
        if (this.#isSuspended(installationId) !== (kind === "pause")) return;
        const waiting = this.#pulls().filter(
            ([key, pull]) => key > after && pull.installationId === installationId,
        );
        const batch = waiting.slice(0, BATCH);
        await Promise.all(
            batch.map(([key, { admission }]) =>
                exports.PullRequest.getByName(key.slice("pull:".length))[kind](admission),
            ),
        );
        if (waiting.length > batch.length) {
            this.#tasks.add({ kind, installationId, after: batch.at(-1)![0] });
        }
    }

    async #check(task: Task<Work> & Check): Promise<void> {
        const { installationId, removal } = task;
        const { appId } = this.#kv.get<Installed>(`installed:${installationId}`) ?? {};
        if (appId !== undefined && appId !== this.env.GITHUB_APP_ID) {
            throw new Error("The app's ID has changed, so GitHub's answers prove nothing");
        }
        const state = await installationState(this.env, installationId);
        if (!this.#tasks.has(task.id)) return;

        const { putOffSince } = task;
        const next = (change: Partial<Check>, delayMs: number) =>
            this.#tasks.add(
                {
                    kind: "check",
                    installationId,
                    removal,
                    putOffSince,
                    ...change,
                },
                delayMs,
            );
        if (state === "gone") {
            const { goneSince = Date.now() } = task;
            const left = goneSince + GONE_MS - Date.now();
            return left > 0 ? next({ goneSince }, left) : this.#end(installationId);
        }
        if (this.#isSuspended(installationId) !== (state === "suspended")) {
            const { toldAt = 0 } = this.#kv.get<Installed>(`installed:${installationId}`) ?? {};
            this.#setSuspended(installationId, state === "suspended", toldAt);
        }
        if (state === "suspended") return this.#checkTomorrow(installationId);

        const { known = this.#repositoriesOf(installationId), ...before } = task.listing ?? {};
        const listing = await listRepositories(
            this.env,
            installationId,
            task.listing && (before as Listing),
        );
        if (!this.#tasks.has(task.id)) return;
        const { suspects } = task;
        if (!listing.complete) return next({ suspects, listing: { ...listing, known } }, 0);

        const ids = new Set(listing.ids);
        for (const id of ids) this.#kv.delete(removedKey(installationId, id));
        const missing = known.filter((id) => !ids.has(id));
        if (missing.length > 0 && !suspects) {
            return next({ suspects: missing }, removal ? 0 : LAG_MS);
        }
        const gone = missing.filter((id) => suspects?.includes(id));
        if (gone.length > 0) this.#remove(installationId, gone);
        if (removal) return next({ removal: false, putOffSince: undefined }, LAG_MS);
        this.#checkTomorrow(installationId);
    }

    #checkTomorrow(installationId: number): void {
        if (this.#repositoriesOf(installationId).length === 0) return;
        this.#tasks.add({ kind: "check", installationId, removal: false }, DAY_MS);
    }

    #checkWithin(
        installationId: number,
        delayMs: number,
        { removal = false, isNews = false } = {},
    ): void {
        const known = this.#checkOf(installationId);
        if (!known) {
            this.#tasks.add({ kind: "check", installationId, removal }, delayMs);
            return;
        }
        const now = Date.now();
        const { goneSince, putOffSince = now } = known;
        const isPutOff =
            isNews &&
            (known.at <= now || known.suspects !== undefined) &&
            now < putOffSince + PUT_OFF_MS;
        if (!removal && !isPutOff && known.at <= now + delayMs) return;
        this.#tasks.remove(known.id);
        const check: Check = {
            kind: "check",
            installationId,
            removal: removal || known.removal,
            goneSince,
        };
        if (isPutOff) this.#tasks.add({ ...check, putOffSince }, delayMs);
        else
            this.#tasks.add(
                { ...check, putOffSince: known.putOffSince },
                Math.min(delayMs, known.at - now),
            );
    }

    #checkOf(installationId: number): (Task<Work> & Check) | undefined {
        return this.#tasks
            .all()
            .find(
                (task): task is Task<Work> & Check =>
                    task.kind === "check" && task.installationId === installationId,
            );
    }

    #checkOthers(installationId: number): void {
        const others = new Set(this.#pulls().map(([, pull]) => pull.installationId));
        others.delete(installationId);
        for (const id of others) this.#checkWithin(id, 0);
    }

    #end(installationId: number): void {
        this.#mark(endedKey(installationId));
        this.#kv.delete(`installed:${installationId}`);
        for (const task of this.#tasks.all()) {
            const pointless = ["check", "pause", "resume"].includes(task.kind);
            if (pointless && "installationId" in task && task.installationId === installationId)
                this.#tasks.remove(task.id);
        }
        this.#eraseLater(installationId, null);
    }

    #remove(installationId: number, repositoryIds: number[]): void {
        for (const id of repositoryIds) this.#mark(removedKey(installationId, id));
        this.#eraseLater(installationId, repositoryIds);
    }

    #eraseLater(installationId: number, repositoryIds: number[] | null): void {
        const upTo = this.#kv.get<number>("order") ?? 0;
        this.#tasks.add({ kind: "erase", installationId, repositoryIds, upTo });
        const repositories = repositoryIds?.length ?? "all";
        console.log({
            event: "deletion started",
            installationId,
            repositories,
        });
    }

    #setSuspended(installationId: number, suspended: boolean, toldAt: number): void {
        const wasSuspended = this.#isSuspended(installationId);
        this.#put(installationId, { suspended, toldAt });
        if (suspended) this.#tasks.add({ kind: "pause", installationId, after: "" });
        else if (wasSuspended) this.#tasks.add({ kind: "resume", installationId, after: "" });
        this.#tidyLater();
    }

    #put(installationId: number, state: Omit<Installed, "appId">): void {
        const known = this.#kv.get<Installed>(`installed:${installationId}`);
        const appId = known?.appId ?? this.env.GITHUB_APP_ID;
        this.#kv.put(`installed:${installationId}`, {
            appId,
            ...state,
        } satisfies Installed);
    }

    #mark(key: `ended:${string}` | `removed:${string}` | `delivery:${string}`): void {
        this.#kv.put(key, Date.now());
        this.#tidyLater();
    }

    #tidyLater(): void {
        if (!this.#tasks.all().some(({ kind }) => kind === "tidy"))
            this.#tasks.add({ kind: "tidy" }, MARK_MS);
    }

    #tidy(): void {
        let left = false;
        for (const prefix of ["ended:", "removed:", "delivery:"]) {
            for (const [key, at] of [...this.#kv.list<number>({ prefix })]) {
                if (at + MARK_MS <= Date.now()) this.#kv.delete(key);
                else left = true;
            }
        }
        if (left) this.#tasks.add({ kind: "tidy" }, DAY_MS);
    }

    async #once(deliveryId: string, installationId: number, handle: () => void): Promise<void> {
        if (this.#kv.get(endedKey(installationId)) || this.#kv.get(`delivery:${deliveryId}`))
            return;
        await this.#tasks.store(() => {
            this.#mark(`delivery:${deliveryId}`);
            handle();
        });
    }

    async #settle(): Promise<void> {
        if (this.#isOfUse()) await this.#tasks.setAlarm();
        else await this.ctx.storage.deleteAll();
    }

    #isOfUse(): boolean {
        for (const [key, value] of this.#kv.list()) {
            const pointless =
                key === "order" ||
                key.startsWith("installed:") ||
                (key.startsWith("task:") && (value as Work).kind === "check");
            if (!pointless) return true;
        }
        return false;
    }

    #pulls(): [string, Pull][] {
        return [...this.#kv.list<Pull>({ prefix: "pull:" })];
    }

    #pull(key: string, admission: string): Pull | undefined {
        const pull = this.#kv.get<Pull>(key);
        return pull?.admission === admission && !this.#isBeingErased(key, pull) ? pull : undefined;
    }

    #isBeingErased(key: string, pull: Pull): boolean {
        return this.#tasks.all().some((task) => task.kind === "erase" && covers(task, key, pull));
    }

    #isSuspended(installationId: number): boolean {
        return this.#kv.get<Installed>(`installed:${installationId}`)?.suspended ?? false;
    }

    #repositoriesOf(installationId: number): number[] {
        const erasing = this.#tasks.all().filter((task) => task.kind === "erase");
        const kept = this.#pulls().filter(
            ([key, pull]) =>
                pull.installationId === installationId &&
                !erasing.some((task) => covers(task, key, pull)),
        );
        return [...new Set(kept.map(([key]) => repositoryOf(key)))];
    }

    #entry(repositoryId: number, number: number): ListEntry | undefined {
        return this.#entries().find(
            (entry) => entry.repository.id === repositoryId && entry.number === number,
        );
    }

    #entries(): ListEntry[] {
        const erasing = this.#tasks.all().filter((task) => task.kind === "erase");
        const entries = this.#pulls().flatMap(([key, pull]) => {
            const hidden =
                this.#isSuspended(pull.installationId) ||
                erasing.some((task) => covers(task, key, pull));
            return pull.entry && !hidden ? [pull.entry] : [];
        });
        return entries.sort((a, b) => b.changedAt - a.changedAt);
    }
}

const endedKey = (installationId: number) => `ended:${installationId}` as const;
const removedKey = (installationId: number, repositoryId: number) =>
    `removed:${installationId}/${repositoryId}` as const;

const repositoryOf = (key: string) => Number(key.slice("pull:".length).split("/")[0]);

const covers = (task: Work & { kind: "erase" }, key: string, pull: Pull) =>
    pull.installationId === task.installationId &&
    pull.order <= task.upTo &&
    (task.repositoryIds === null || task.repositoryIds.includes(repositoryOf(key)));

function listed(entry: ListEntry): ListedReview {
    const { installationId: _, admission: __, repository, title, ...rest } = entry;
    const { severities = null, filesRead = null, dependencies = null } = entry;
    const { id, owner, name } = repository;
    return {
        ...rest,
        title: visible(title),
        severities,
        filesRead,
        dependencies,
        repository: { id, owner, name },
    };
}
