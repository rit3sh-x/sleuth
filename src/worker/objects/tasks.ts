export type Task<Work> = { id: string; at: number; failures: number } & Work;

export const RETRY_MS = [10_000, 30_000, 90_000, 270_000, 810_000];

export class TaskQueue<Work extends { kind: string }> {
    readonly #storage: DurableObjectStorage;

    constructor(storage: DurableObjectStorage) {
        this.#storage = storage;
    }

    add(work: Work, delayMs = 0): void {
        const id = crypto.randomUUID();
        const at = Date.now() + Math.max(0, delayMs);
        this.#storage.kv.put(`task:${id}`, { ...work, id, at, failures: 0 });
    }

    all(): Task<Work>[] {
        const tasks = [...this.#storage.kv.list<Task<Work>>({ prefix: "task:" })].map(
            ([, task]) => task,
        );
        return tasks.sort((a, b) => a.at - b.at);
    }

    due(): Task<Work> | undefined {
        const next = this.all()[0];
        return next && next.at <= Date.now() ? next : undefined;
    }

    has(id: string): boolean {
        return this.#storage.kv.get(`task:${id}`) !== undefined;
    }

    remove(id: string): void {
        this.#storage.kv.delete(`task:${id}`);
    }

    removeKinds(...kinds: Work["kind"][]): void {
        for (const { id, kind } of this.all()) if (kinds.includes(kind)) this.remove(id);
    }

    retry(task: Task<Work>, delayMs: number): void {
        const { id, failures } = task;
        this.#storage.kv.put(`task:${id}`, {
            ...task,
            failures: failures + 1,
            at: Date.now() + delayMs,
        });
    }

    async store(change: () => void): Promise<void> {
        let alarm: Promise<void> | undefined;
        this.#storage.transactionSync(() => {
            change();
            alarm = this.setAlarm();
        });
        await alarm;
    }

    async doNext(
        work: (task: Task<Work>) => Promise<void>,
        failed: (task: Task<Work>, error: Error) => void,
    ): Promise<void> {
        const task = this.due();
        if (!task) return;
        try {
            await work(task);
            this.remove(task.id);
        } catch (error) {
            failed(task, error as Error);
        }
    }

    setAlarm(): Promise<void> {
        const next = this.all()[0];
        return next ? this.#storage.setAlarm(next.at) : this.#storage.deleteAlarm();
    }
}
