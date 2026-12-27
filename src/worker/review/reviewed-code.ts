import type { WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import {
    type ChangedFile,
    GitHubClient,
    MAX_COMPARED_FILES,
    type PullRequestRef,
} from "@/worker/github/github-client.ts";
import { type FileDiff, parsePatch } from "./diff.ts";
import { importsOf } from "./imports.ts";
import { type RequestCounter, tooLarge } from "./outside-requests.ts";
import { loosely } from "./shape.ts";
import { Attributes, ATTRIBUTES_FILE, skipReason, type FileSkipReason } from "./skipped-files.ts";

const MAX_BATCH_BYTES = 500_000;
const MAX_BATCH_FILES = 200;
const MAX_BATCHES = 4;
const FOR_LATER_FILES = 4;
const RESTART = 3;
const TOKEN_MS = 45 * 60_000;

const SOURCE =
    /\.(?:[cm]?[jt]sx?|vue|svelte|astro|py|rb|go|rs|java|kts?|scala|cs|fs|php|swift|c|h|cc|cpp|hpp|m|ex|exs|erl|clj|dart|lua|sh|sql|graphql|proto|prisma)$/i;
const TEST =
    /(?:^|\/)(?:tests?|__tests__|e2e|spec)\/|[._-](?:test|spec)\.\w+$|(?:^|\/)test_\w+\.py$/i;

export const isTest = (path: string) => TEST.test(path);

const READ: WorkflowStepConfig = {
    retries: { limit: 3, delay: "10 seconds", backoff: "exponential" },
    timeout: "1 minute",
};

type Changed = { path: string; reviewed: boolean };

export class ReviewedCode {
    readonly requests: RequestCounter;
    readonly #env: Env;
    readonly #pullRequest: PullRequestRef;
    readonly #headSha: string;
    #github: { client: GitHubClient; since: number } | undefined;
    #changes: Map<string, ChangedFile> | undefined;
    readonly #diffs = new Map<string, FileDiff>();
    #sizes: Map<string, number> | undefined;
    #links: string[] = [];
    readonly #texts = new Map<string, string | null>();
    #attributes: Attributes | undefined;
    #skipped = new Map<string, FileSkipReason | undefined>();
    #coverage: { searched: number; all: number } | undefined;
    #changed = new Map<string, boolean>();
    #relevant: string[] = [];
    #planned = 0;
    #batches = 0;
    #restarted = false;
    #ready = false;

    constructor(env: Env, pullRequest: PullRequestRef, headSha: string, requests: RequestCounter) {
        this.#env = env;
        this.#pullRequest = pullRequest;
        this.#headSha = headSha;
        this.requests = requests;
    }

    get ready(): boolean {
        return this.#ready;
    }

    async ask<T>(question: (github: GitHubClient) => Promise<T>): Promise<T> {
        try {
            if (!this.#github || Date.now() - this.#github.since > TOKEN_MS) {
                const client = await GitHubClient.connect(
                    this.#env,
                    this.#pullRequest,
                    { contents: "read", pull_requests: "read" },
                    this.requests.count,
                );
                this.#github = { client, since: Date.now() };
            }
            return await question(this.#github.client);
        } catch (error) {
            this.#github = undefined;
            throw error;
        }
    }

    keepDiff(files: ChangedFile[]): void {
        this.#changes = new Map(files.map((file) => [file.path, file]));
    }

    async load(
        step: WorkflowStep,
        change: { mergeBaseSha: string; files: Changed[] },
    ): Promise<void> {
        this.#changed = new Map(change.files.map(({ path, reviewed }) => [path, reviewed]));
        if (!this.#changes) {
            await this.#fresh(step, "read the diff again", async (github) => {
                const { files } = await github.diff(change.mergeBaseSha, this.#headSha);
                if (files.length >= MAX_COMPARED_FILES) throw tooLarge();
                this.keepDiff(files);
            });
        }
        if (!this.#sizes) {
            await this.#fresh(step, "list the files", async (github) => {
                await this.#list(github);
            });
        }
        this.#planned = await step.do("plan the reading", async () => {
            const affordable = Math.floor((this.requests.left - RESTART - FOR_LATER_FILES) / 2);
            return Math.max(1, Math.min(MAX_BATCHES, affordable));
        });
        for (let batch = this.#nextBatch(); batch.length > 0; batch = this.#nextBatch()) {
            const paths = batch;
            await this.#fresh(step, `read files ${this.#batches + 1}`, (github) =>
                this.#read(github, paths),
            );
            this.#batches++;
        }
        this.#ready = true;
    }

    async lookUp(paths: string[], { quoted, search }: { quoted: string[]; search: boolean }) {
        this.#changed = new Map(quoted.map((path) => [path, true]));
        if (!this.#sizes) await this.ask((github) => this.#list(github));
        const wanted = [...attributeFilesFor([...quoted, ...paths]), ...paths];
        if (!search) return this.fetch(wanted, { needed: true });
        this.#planned = MAX_BATCHES;
        const readable = wanted.filter(
            (path) => !this.skipReason(path) && (this.#sizes!.get(path) ?? 0) <= MAX_BATCH_BYTES,
        );
        for (;;) {
            const batch = this.#nextBatch(readable);
            if (batch.length === 0) return;
            await this.ask((github) => this.#read(github, batch));
            this.#batches++;
        }
    }

    async #list(github: GitHubClient): Promise<void> {
        const listing = await github.listFiles(this.#headSha);
        if (!listing) throw tooLarge();
        this.#sizes = new Map(listing.files.map(({ path, size }) => [path, size]));
        this.#links = listing.links;
    }

    async links(): Promise<string[]> {
        if (!this.#sizes) await this.ask((github) => this.#list(github));
        return this.#links;
    }

    async #fresh(
        step: WorkflowStep,
        name: string,
        work: (github: GitHubClient) => Promise<void>,
    ): Promise<void> {
        for (let time = 1; ; time++) {
            let ran = false;
            await step.do(time === 1 ? name : `${name} (${time})`, READ, async () => {
                this.requests.begin(name);
                await this.ask(work);
                ran = true;
            });
            if (ran) return;
            this.#restarted = true;
        }
    }

    #nextBatch(wanted: string[] = []): string[] {
        const unread = (path: string) => this.#sizes!.has(path) && !this.#texts.has(path);
        const reviewed = [...this.#changed].flatMap(([path, reviewed]) => (reviewed ? path : []));
        const needed = [
            ...wanted,
            ...reviewed,
            ...attributeFilesFor([...this.#changed.keys()]),
        ].filter(unread);
        const planned = this.#batches < this.#planned;
        if (planned && this.#batches < 2) this.#relevant = this.#byRelevance();
        const rest = planned ? this.#relevant.filter(unread) : [];

        const batch: string[] = [];
        let bytes = 0;
        for (const path of new Set([...needed, ...rest])) {
            const size = this.#sizes!.get(path)!;
            if (batch.length > 0 && bytes + size > MAX_BATCH_BYTES) continue;
            batch.push(path);
            bytes += size;
            if (batch.length >= MAX_BATCH_FILES) break;
        }
        return batch;
    }

    #byRelevance(): string[] {
        const imported = new Set<string>();
        const near = new Set<string>();
        for (const path of this.#changed.keys()) {
            for (const each of importsOf(path, this.#texts.get(path) ?? "", this))
                imported.add(each.path);
            for (const folder of foldersOf(path)) near.add(folder);
        }
        const rank = (path: string) => {
            if (imported.has(path)) return -1000;
            const closest = foldersOf(path).findLastIndex((folder) => near.has(folder));
            return (SOURCE.test(path) ? 0 : 200) + (TEST.test(path) ? 100 : 0) - closest;
        };
        return [...this.#sizes!]
            .filter(([path, size]) => size <= MAX_BATCH_BYTES && !this.skipReason(path))
            .map(([path]) => ({ path, rank: rank(path) }))
            .sort((a, b) => a.rank - b.rank)
            .map(({ path }) => path);
    }

    async #read(github: GitHubClient, paths: string[]): Promise<void> {
        const contents = await github.filesAt(
            paths.map((path) => ({ commitSha: this.#headSha, path })),
        );
        paths.forEach((path, index) => {
            const content = contents[index]!;
            this.#texts.set(path, content.kind === "text" ? content.text : null);
        });
        this.#coverage = undefined;
        if (paths.some(isAttributesFile)) {
            this.#attributes = undefined;
            this.#skipped.clear();
        }
    }

    async fetch(paths: string[], { needed = false } = {}): Promise<void> {
        const batch: string[] = [];
        let bytes = 0;
        for (const path of new Set(paths)) {
            const size = this.#sizes!.get(path);
            if (size === undefined || this.#texts.has(path) || this.skipReason(path)) continue;
            if (bytes + size > MAX_BATCH_BYTES || batch.length >= MAX_BATCH_FILES) continue;
            batch.push(path);
            bytes += size;
        }
        if (batch.length === 0) return;
        const kept = this.#restarted ? 0 : RESTART + this.#batches;
        if (!needed && this.requests.left <= kept) return;
        await this.ask((github) => this.#read(github, batch));
    }

    diff(path: string): FileDiff | undefined {
        const file =
            this.#changes!.get(path) ??
            [...this.#changes!.values()].find(({ previousPath }) => previousPath === path);
        if (!file || !this.#changed.get(file.path)) return;
        const { status, previousPath, patch = "" } = file;
        const diff = this.#diffs.get(file.path) ?? {
            path: file.path,
            status,
            previousPath,
            hunks: parsePatch(patch),
        };
        this.#diffs.set(file.path, diff);
        return diff;
    }

    paths(): string[] {
        return [...this.#sizes!.keys()];
    }

    has(path: string): boolean {
        return this.#sizes?.has(path) ?? false;
    }

    named(file: string): string {
        const isKnown = (path: string) => this.has(path) || this.diff(path) !== undefined;
        if (isKnown(file)) return file;
        const plain = file.trim().replace(/^\.?\//, "");
        if (isKnown(plain)) return plain;
        const spaced = [...this.#changed.keys()].find((path) => path.trim() === plain);
        if (spaced !== undefined) return spaced;
        const all = new Set([...this.#changed.keys(), ...(this.#sizes?.keys() ?? [])]);
        const similar = [...all].filter((path) => loosely(path) === loosely(file));
        return similar.length === 1 ? similar[0]! : plain;
    }

    skipReason(path: string): FileSkipReason | undefined {
        if (!this.#skipped.has(path)) {
            this.#attributes ??= new Attributes(
                [...this.#texts].flatMap(([path, text]) =>
                    text !== null && isAttributesFile(path) ? { path, text } : [],
                ),
            );
            this.#skipped.set(path, skipReason(path, this.#attributes));
        }
        return this.#skipped.get(path);
    }

    text(path: string): string | undefined {
        const text = this.#texts.get(path);
        return typeof text === "string" && !this.#unwanted(path) ? text : undefined;
    }

    *searched(): Generator<{ path: string; text: string }> {
        for (const path of this.#texts.keys()) {
            const text = this.text(path);
            if (text !== undefined) yield { path, text };
        }
    }

    coverage(): { searched: number; all: number } {
        this.#coverage ??= {
            searched: [...this.searched()].length,
            all: this.paths().filter((path) => !this.#unwanted(path)).length,
        };
        return this.#coverage;
    }

    #unwanted(path: string): boolean {
        const reviewed = this.#changed.get(path);
        return reviewed === undefined ? this.skipReason(path) !== undefined : !reviewed;
    }
}

const isAttributesFile = (path: string) => path.split("/").at(-1) === ATTRIBUTES_FILE;

const foldersOf = (path: string): string[] => {
    const parts = path.split("/").slice(0, -1);
    return ["", ...parts.map((_, index) => `${parts.slice(0, index + 1).join("/")}/`)];
};

const MAX_ATTRIBUTE_FILES = 40;

export function attributeFilesFor(paths: string[]): string[] {
    const folders = [...new Set(paths.flatMap(foldersOf))].sort((a, b) => a.length - b.length);
    return folders.slice(0, MAX_ATTRIBUTE_FILES).map((folder) => folder + ATTRIBUTES_FILE);
}
