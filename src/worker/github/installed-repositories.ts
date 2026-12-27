import type { Octokit } from "@octokit/core";
import { appOctokit } from "./github-app.ts";
import { attempt, GitHubError, installationOctokit } from "./github-client.ts";

const PAGE_SIZE = 100;
const PAGES_AT_ONCE = 5;

export type Listing = {
    nextPage: number;
    total: number;
    ids: number[];
    complete: boolean;
};

export async function installationState(
    env: Env,
    installationId: number,
): Promise<"active" | "suspended" | "gone"> {
    const octokit = appOctokit(env);
    try {
        const { data } = await attempt("look up the installation", () =>
            octokit.request("GET /app/installations/{installation_id}", {
                installation_id: installationId,
            }),
        );
        if (Number(data.id) !== installationId)
            throw new GitHubError("say which installation it is");
        return data.suspended_at ? "suspended" : "active";
    } catch (error) {
        if ((error as GitHubError).status !== 404) throw error;
        const { data } = await attempt("look up the app", () => octokit.request("GET /app"));
        if (![String(data?.id), data?.client_id].includes(env.GITHUB_APP_ID)) {
            throw new GitHubError("confirm which app this is");
        }
        return "gone";
    }
}

export async function listRepositories(
    env: Env,
    installationId: number,
    listing?: Listing,
): Promise<Listing> {
    const octokit = await installationOctokit(env, {
        installationId,
        permissions: { metadata: "read" },
    });
    const ids = new Set(listing?.ids);
    let { nextPage = 1, total } = listing ?? {};
    for (let read = 0; read < PAGES_AT_ONCE; read++, nextPage++) {
        const page = await repositoryPage(octokit, nextPage);
        total ??= page.total;
        for (const id of page.ids) ids.add(id);
        if (page.total !== total || ids.size > total) throw incomplete();
        if (ids.size === total) return { nextPage, total, ids: [...ids], complete: true };
        if (nextPage * PAGE_SIZE >= total) throw incomplete();
    }
    return { nextPage, total: total!, ids: [...ids], complete: false };
}

async function repositoryPage(octokit: Octokit, page: number) {
    const { data } = await attempt("list the installation's repositories", () =>
        octokit.request("GET /installation/repositories", {
            per_page: PAGE_SIZE,
            page,
        }),
    );
    const { total_count: total, repositories } = data ?? {};
    if (!Number.isInteger(total) || !Array.isArray(repositories)) throw incomplete();
    return { total, ids: repositories.map(({ id }) => Number(id)) };
}

const incomplete = () => new GitHubError("give a complete list of the installation's repositories");
