import { Octokit } from "@octokit/core";
import type { Markdown } from "@/worker/lib/markdown.ts";
import { readText } from "@/worker/lib/read-text.ts";
import { appAuth } from "./github-app.ts";

export type Repository = {
    id: number;
    ownerId: number;
    owner: string;
    name: string;
};

export type PullRequestRef = {
    installationId: number;
    repository: Repository;
    number: number;
};

export type Account = { id: number; login: string };

export type Snapshot = {
    title: string;
    headSha: string;
    base?: string;
    open: boolean;
    draft: boolean;
    fork: boolean;
    openedByBot: boolean;
    updatedAt: number;
    closedAt: number | null;
};

export type PullRequestPayload = {
    title: string;
    state: string;
    draft?: boolean;
    updated_at: string;
    closed_at?: string | null;
    user: { type?: string } | null;
    head: { sha: string; repo: { id: number | bigint } | null };
    base: { ref: string; repo: { id: number | bigint } };
};

export function snapshot(payload: PullRequestPayload): Snapshot {
    return {
        title: payload.title,
        headSha: payload.head.sha,
        base: payload.base.ref,
        open: payload.state === "open",
        draft: payload.draft ?? false,
        fork: payload.head.repo?.id !== payload.base.repo.id,
        openedByBot: payload.user?.type === "Bot",
        updatedAt: Date.parse(payload.updated_at),
        closedAt: payload.closed_at ? Date.parse(payload.closed_at) : null,
    };
}

export type PullRequestDetails = Snapshot & {
    baseSha: string;
    changedFiles: number;
    description: string;
};

export type ChangedFile = {
    path: string;
    status: string;
    previousPath?: string;
    blobSha: string | null;
    changes: number;
    patch?: string;
};

export type Diff = {
    mergeBaseSha: string;
    files: ChangedFile[];
};

export type FileContent =
    { kind: "text"; text: string } | { kind: "cut-off" } | { kind: "binary" } | { kind: "missing" };

export type FileRef = { commitSha: string; path: string };

export type Listing = {
    files: { path: string; size: number }[];
    links: string[];
};

export type CountRequest = (requests?: number) => Promise<void>;

const MAX_LIST_BYTES = 1_500_000;

export type Side = "LEFT" | "RIGHT";

export type ReviewComment = {
    path: string;
    line: number;
    side: Side;
    body: Markdown;
    findingId: string;
};

export const MAX_COMPARED_FILES = 300;

export class GitHubError extends Error {
    readonly status: number | undefined;

    constructor(action: string, status?: number) {
        super(`GitHub could not ${action}${status ? ` (HTTP ${status})` : ""}`);
        this.name = "GitHubError";
        this.status = status;
    }

    get permanent(): boolean {
        return [404, 410, 422].includes(this.status ?? 0);
    }
}

export async function attempt<T>(action: string, request: () => Promise<T>): Promise<T> {
    try {
        return await request();
    } catch (error) {
        const status = (error as { status?: unknown }).status;
        throw new GitHubError(action, typeof status === "number" ? status : undefined);
    }
}

type Permissions = Record<string, "read" | "write">;

export async function installationOctokit(
    env: Env,
    access: {
        installationId: number;
        repositoryIds?: number[];
        permissions: Permissions;
    },
): Promise<Octokit> {
    const auth = appAuth(env);
    const { token } = await attempt("create an installation token", () =>
        auth({ type: "installation", ...access }),
    );
    return new Octokit({ auth: token, userAgent: "sleuth" });
}

export class GitHubClient {
    readonly #octokit: Octokit;
    readonly #ref: { owner: string; repo: string; pull_number: number };
    readonly #repositoryId: number;
    readonly #count: CountRequest | undefined;

    private constructor(
        octokit: Octokit,
        { repository, number }: PullRequestRef,
        count: CountRequest | undefined,
    ) {
        this.#octokit = octokit;
        this.#count = count;
        this.#repositoryId = repository.id;
        this.#ref = {
            owner: repository.owner,
            repo: repository.name,
            pull_number: number,
        };
    }

    static async connect(
        env: Env,
        pullRequest: PullRequestRef,
        permissions: Permissions,
        count?: CountRequest,
    ): Promise<GitHubClient> {
        await count?.();
        const octokit = await installationOctokit(env, {
            installationId: pullRequest.installationId,
            repositoryIds: [pullRequest.repository.id],
            permissions,
        });
        return new GitHubClient(octokit, pullRequest, count);
    }

    async #attempt<T>(action: string, request: () => Promise<T>): Promise<T> {
        await this.#count?.();
        return attempt(action, request);
    }

    async pullRequest(): Promise<PullRequestDetails> {
        const { data } = await this.#attempt("load the pull request", () =>
            this.#octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", this.#ref),
        );
        if (Number(data.base.repo.id) !== this.#repositoryId) {
            throw new GitHubError("load the pull request: its repository has another name now");
        }
        return {
            ...snapshot(data),
            baseSha: data.base.sha,
            changedFiles: data.changed_files,
            description: data.body ?? "",
        };
    }

    async diff(baseSha: string, headSha: string): Promise<Diff> {
        const { owner, repo } = this.#ref;
        const data = await this.#attempt("compare the commits", async () => {
            const reply = await this.#octokit.request(
                "GET /repos/{owner}/{repo}/compare/{basehead}",
                {
                    owner,
                    repo,
                    basehead: `${baseSha}...${headSha}`,
                    per_page: 1,
                    request: { parseSuccessResponseBody: false },
                },
            );
            const body = reply.data as unknown as ReadableStream<Uint8Array>;
            return new Response(body).json<typeof reply.data>();
        });
        return {
            mergeBaseSha: data.merge_base_commit.sha,
            files: (data.files ?? []).map((file) => ({
                path: file.filename,
                status: file.status,
                previousPath: file.previous_filename,
                blobSha: file.status === "removed" ? null : file.sha,
                changes: file.changes,
                patch: file.patch,
            })),
        };
    }

    async listFiles(commitSha: string): Promise<Listing | null> {
        const { owner, repo } = this.#ref;
        const { data } = await this.#attempt("list the files", () =>
            this.#octokit.request("GET /repos/{owner}/{repo}/git/trees/{tree_sha}", {
                owner,
                repo,
                tree_sha: commitSha,
                recursive: "1",
                request: { parseSuccessResponseBody: false },
            }),
        );
        return attempt("list the files", async () => {
            const body = data as unknown as ReadableStream<Uint8Array>;
            const text = await readText(body, MAX_LIST_BYTES);
            if (text === null) return null;
            const { tree, truncated } = JSON.parse(text) as typeof data;
            if (truncated) return null;
            const isLink = ({ mode }: (typeof tree)[number]) => mode === "120000";
            return {
                files: tree
                    .filter((entry) => entry.type === "blob" && !isLink(entry))
                    .map(({ path, size }) => ({ path, size: size ?? 0 })),
                links: tree.filter(isLink).map(({ path }) => path),
            };
        });
    }

    async fileKinds(
        blobShas: string[],
        small: FileRef[],
    ): Promise<{
        kinds: Map<string, FileContent["kind"]>;
        small: FileContent[];
    }> {
        const shas = [...new Set(blobShas)];
        if (!shas.every((sha) => /^[0-9a-f]{40,64}$/.test(sha))) {
            throw new GitHubError("read the files: unexpected blob ID");
        }
        if (shas.length === 0)
            return {
                kinds: new Map(),
                small: small.map(() => ({ kind: "missing" })),
            };
        const lookups = shas.map(
            (sha, index) =>
                `b${index}: object(oid: "${sha}") { ... on Blob { isBinary isTruncated } }`,
        );
        const found = await this.#blobs("read the files", lookups, small);
        return {
            kinds: new Map(shas.map((sha, index) => [sha, kindOf(found[`b${index}`])])),
            small: small.map((_, index) => content(found[`f${index}`])),
        };
    }

    async largeFile({ commitSha, path }: FileRef, maxBytes: number): Promise<FileContent> {
        const { owner, repo } = this.#ref;
        try {
            const { data } = await this.#attempt("read a file", () =>
                this.#octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
                    owner,
                    repo,
                    path,
                    ref: commitSha,
                    headers: { accept: "application/vnd.github.raw+json" },
                    request: { parseSuccessResponseBody: false },
                }),
            );
            const text = await attempt("read a file", () =>
                readText(data as unknown as ReadableStream<Uint8Array>, maxBytes),
            );
            return text === null ? { kind: "cut-off" } : { kind: "text", text };
        } catch (error) {
            if ((error as GitHubError).status === 404) return { kind: "missing" };
            throw error;
        }
    }

    async filesAt(refs: FileRef[]): Promise<FileContent[]> {
        if (refs.length === 0) return [];
        const found = await this.#blobs("read files by path", [], refs);
        return refs.map((_, index) => content(found[`f${index}`]));
    }

    async #blobs(
        action: string,
        lookups: string[],
        refs: FileRef[],
    ): Promise<Record<string, Blob | null>> {
        const paths = refs.map(({ commitSha, path }, index) => [
            `p${index}`,
            `${commitSha}:${path}`,
        ]);
        const byPath = refs.map(
            (_, index) =>
                `f${index}: object(expression: $p${index}) { ... on Blob { text isBinary isTruncated } }`,
        );
        const names = [
            "$owner: String!",
            "$repo: String!",
            ...paths.map(([name]) => `$${name}: String!`),
        ];
        const { owner, repo } = this.#ref;
        return this.#attempt(action, async () => {
            const { data } = await this.#octokit.request("POST /graphql", {
                query: `query (${names.join(", ")}) {
          repository(owner: $owner, name: $repo) { ${[...lookups, ...byPath].join("\n")} }
        }`,
                variables: { owner, repo, ...Object.fromEntries(paths) },
                request: { parseSuccessResponseBody: false },
            });
            const reply = await new Response(data as ReadableStream<Uint8Array>).json<{
                data?: { repository?: Record<string, Blob | null> | null };
                errors?: unknown;
            }>();
            if (reply.errors || !reply.data?.repository) throw new Error("incomplete reply");
            return reply.data.repository;
        });
    }

    async canWrite(account: Account): Promise<boolean> {
        const { owner, repo } = this.#ref;
        const { data } = await this.#attempt("check the commenter's access", () =>
            this.#octokit.request("GET /repos/{owner}/{repo}/collaborators/{username}/permission", {
                owner,
                repo,
                username: account.login,
            }),
        ).catch((error: GitHubError) => {
            if (error.status === 404) return { data: null };
            throw error;
        });
        return data?.user?.id === account.id && ["admin", "write"].includes(data.permission);
    }

    async findReview(runId: string): Promise<number | null> {
        return findOurs(marker("run", runId), (page) =>
            this.#attempt("list the reviews", () =>
                this.#octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews", {
                    ...this.#ref,
                    per_page: PAGE_SIZE,
                    page,
                }),
            ),
        );
    }

    async findComment(kind: CommentKind, id: string): Promise<number | null> {
        const { owner, repo, pull_number } = this.#ref;
        return findOurs(marker(kind, id), (page) =>
            this.#attempt("list the comments", () =>
                this.#octokit.request("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", {
                    owner,
                    repo,
                    issue_number: pull_number,
                    per_page: PAGE_SIZE,
                    page,
                }),
            ),
        );
    }

    async comment(kind: CommentKind, id: string, body: Markdown): Promise<number> {
        const { owner, repo, pull_number } = this.#ref;
        const { data } = await this.#attempt("post a comment", () =>
            this.#octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
                owner,
                repo,
                issue_number: pull_number,
                body: `${body.text}\n\n${marker(kind, id)}`,
            }),
        );
        return Number(data.id);
    }

    async editComment(
        commentId: number,
        kind: CommentKind,
        id: string,
        body: Markdown,
    ): Promise<void> {
        const { owner, repo } = this.#ref;
        await this.#attempt("edit a comment", () =>
            this.#octokit.request("PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}", {
                owner,
                repo,
                comment_id: commentId,
                body: `${body.text}\n\n${marker(kind, id)}`,
            }),
        );
    }

    async publishReview(
        runId: string,
        commitSha: string,
        body: Markdown,
        comments: ReviewComment[] = [],
    ): Promise<number> {
        const { data } = await this.#attempt("publish the review", () =>
            this.#octokit.request("POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews", {
                ...this.#ref,
                commit_id: commitSha,
                event: "COMMENT",
                body: `${body.text}\n\n${marker("run", runId)}`,
                comments: comments.map(({ body, findingId, ...place }) => ({
                    ...place,
                    body: `${body.text}\n\n${marker("finding", findingId)}`,
                })),
            }),
        );
        return Number(data.id);
    }

    async commentIds(reviewId: number): Promise<Record<string, number>> {
        return this.#attempt("list the review's comments", async () => {
            const { data } = await this.#octokit.request(
                "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}/comments",
                {
                    ...this.#ref,
                    review_id: reviewId,
                    per_page: PAGE_SIZE,
                    request: { signal: AbortSignal.timeout(10_000) },
                },
            );
            return Object.fromEntries(
                data.flatMap(({ id, body }) => {
                    const findingId = FINDING_MARKER.exec(body)?.[1];
                    return findingId ? [[findingId, Number(id)]] : [];
                }),
            );
        });
    }
}

type CommentKind = "reply" | "status";

const marker = (kind: "run" | "finding" | CommentKind, id: string) =>
    `<!-- sleuth:${kind}=${id} -->`;

const FINDING_MARKER = /<!-- sleuth:finding=([\w-]+) -->\s*$/;

const PAGE_SIZE = 100;

type Post = {
    id: number | bigint;
    body?: string | null;
    user?: { type?: string } | null;
};

async function findOurs(
    marker: string,
    list: (page: number) => Promise<{ data: Post[] }>,
): Promise<number | null> {
    for (let page = 1; ; page++) {
        const { data } = await list(page);
        const ours = data.find(({ body, user }) => user?.type === "Bot" && body?.includes(marker));
        if (ours) return Number(ours.id);
        if (data.length < PAGE_SIZE) return null;
    }
}

type Blob = {
    text?: string | null;
    isBinary?: boolean | null;
    isTruncated?: boolean;
};

function kindOf(blob: Blob | null | undefined): FileContent["kind"] {
    if (blob?.isBinary === undefined) return "missing";
    if (blob.isBinary !== false) return "binary";
    return blob.isTruncated ? "cut-off" : "text";
}

function content(blob: Blob | null | undefined): FileContent {
    const kind = kindOf(blob);
    if (kind !== "text") return { kind };
    return typeof blob?.text === "string" ? { kind, text: blob.text } : { kind: "binary" };
}
