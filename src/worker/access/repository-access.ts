import type { Octokit } from "@octokit/core";
import { attempt, GitHubError, installationOctokit } from "@/worker/github/github-client.ts";

export type Access = "open" | "closed" | "unknown";

const MAX_CHECKS = 30;
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

export async function repositoriesOpenTo(
    env: Env,
    installationId: number,
    userId: number,
    repositoryIds: number[],
): Promise<{
    answers: Map<number, Access>;
    username: string | null;
    failed?: true;
}> {
    let username: string | null = null;
    const answers = new Map<number, Access>(repositoryIds.map((id) => [id, "unknown"]));
    try {
        const octokit = await installationOctokit(env, {
            installationId,
            permissions: { metadata: "read" },
        });
        const { names, complete } = await currentNames(octokit, repositoryIds);
        if (complete) for (const id of repositoryIds) if (!names.has(id)) answers.set(id, "closed");
        if (names.size === 0) return { answers, username };

        username = await usernameOf(octokit, userId);
        const login = username;
        await Promise.all(
            [...names].slice(0, MAX_CHECKS).map(async ([id, repository]) => {
                const open =
                    login !== null &&
                    (await canOpen(octokit, repository, {
                        id: userId,
                        username: login,
                    }));
                answers.set(id, open ? "open" : "closed");
            }),
        );
    } catch (error) {
        if (!(error instanceof GitHubError)) throw error;
        if (error.status === 404) {
            return {
                answers: new Map(repositoryIds.map((id) => [id, "closed"])),
                username,
            };
        }
        console.error({ event: "access check failed", message: error.message });
        return { answers, username, failed: true };
    }
    return { answers, username };
}

type Name = { owner: string; repo: string };

async function currentNames(octokit: Octokit, ids: number[]) {
    const found = new Map<number, Name>();
    let complete = false;
    for (let page = 1; page <= MAX_PAGES && !complete && found.size < ids.length; page++) {
        const { data } = await attempt("list the installation's repositories", () =>
            octokit.request("GET /installation/repositories", {
                per_page: PAGE_SIZE,
                page,
            }),
        );
        for (const { id, name, owner } of data.repositories) {
            if (ids.includes(Number(id))) found.set(Number(id), { owner: owner.login, repo: name });
        }
        complete = data.repositories.length < PAGE_SIZE;
    }
    const names = new Map(ids.flatMap((id) => (found.has(id) ? [[id, found.get(id)!]] : [])));
    return { names, complete };
}

const CAN_OPEN = ["admin", "maintain", "write", "triage", "read"];

async function usernameOf(octokit: Octokit, userId: number): Promise<string | null> {
    const reply = await unless404(
        attempt("look up the user", () =>
            octokit.request("GET /user/{account_id}", { account_id: userId }),
        ),
    );
    return reply && reply.data.login;
}

async function canOpen(
    octokit: Octokit,
    repository: Name,
    user: { id: number; username: string },
): Promise<boolean> {
    const reply = await unless404(
        attempt("check a user's access", () =>
            octokit.request("GET /repos/{owner}/{repo}/collaborators/{username}/permission", {
                ...repository,
                username: user.username,
            }),
        ),
    );
    return Number(reply?.data.user?.id) === user.id && CAN_OPEN.includes(reply!.data.permission);
}

const unless404 = <T>(reply: Promise<T>): Promise<T | null> =>
    reply.catch((error: GitHubError) => {
        if (error.status === 404) return null;
        throw error;
    });
