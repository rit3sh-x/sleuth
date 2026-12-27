import { verify } from "@octokit/webhooks-methods";
import { exports } from "cloudflare:workers";
import { Hono } from "hono";
import { appKey, requireSettings } from "@/worker/github/github-app.ts";
import {
    type Account,
    type PullRequestPayload,
    type PullRequestRef,
    snapshot,
} from "@/worker/github/github-client.ts";
import { readText } from "@/worker/lib/read-text.ts";
import type { Received } from "@/worker/objects/pull-request.ts";

const MAX_BODY_BYTES = 1024 * 1024;

type Event = {
    action: string;
    installation?: { id: number };
    repository: { id: number; name: string; owner: { id: number; login: string } };
};

type PullRequestEvent = Event & {
    number: number;
    pull_request: PullRequestPayload;
    changes?: { base?: { ref?: { from: string } } };
};

type IssueCommentEvent = Event & {
    issue: { number: number; pull_request?: object };
    comment: { body: string; created_at: string; user: (Account & { type: string }) | null };
};

type InstallationEvent = {
    action: string;
    installation: { id: number; account: { id: number }; updated_at: string };
    repositories_removed?: { id: number }[];
    repositories_added?: { id: number }[];
};

const COMMAND = "@sleuth review";

const ACTIONS = [
    "opened",
    "reopened",
    "synchronize",
    "ready_for_review",
    "converted_to_draft",
    "closed",
];

export const webhook = new Hono<{ Bindings: Env }>();

webhook.post("/", async (c) => {
    const reject = (status: 400 | 401 | 413, reason: string) => {
        console.warn({ event: "webhook rejected", reason });
        return c.json({ error: reason }, status);
    };

    const signature = c.req.header("x-hub-signature-256");
    if (!signature) return reject(401, "unsigned");
    const body = await readText(c.req.raw.body, MAX_BODY_BYTES);
    if (body === null) return reject(413, "too large");
    if (!(await isSigned(c.env, body, signature))) return reject(401, "wrong signature");

    const name = c.req.header("x-github-event");
    if (!isUsed(name)) return c.json({ ignored: "event" });
    const deliveryId = c.req.header("x-github-delivery");
    if (!deliveryId) return reject(400, "no delivery ID");
    let event: Event | InstallationEvent;
    try {
        event = JSON.parse(body);
    } catch {
        return reject(400, "not JSON");
    }
    let result: Result;
    if (name === "installation" || name === "installation_repositories") {
        result = await handleInstallation(deliveryId, name, event as InstallationEvent);
    } else if (name === "pull_request") {
        result = await handlePullRequest(deliveryId, event as PullRequestEvent);
    } else {
        result = await handleComment(deliveryId, event as IssueCommentEvent);
    }
    return result === "handled" ? c.json({ ok: true }, 202) : c.json({ ignored: result });
});

type Result = Received | "action" | "comment";

const EVENTS = [
    "pull_request",
    "issue_comment",
    "installation",
    "installation_repositories",
] as const;

const isUsed = (name: string | undefined): name is (typeof EVENTS)[number] =>
    EVENTS.some((event) => event === name);

async function handleInstallation(
    deliveryId: string,
    name: "installation" | "installation_repositories",
    event: InstallationEvent,
): Promise<Result> {
    const { id, account, updated_at } = event.installation;
    const owner = exports.Installation.getByName(String(account.id));
    const ids = (repositories: { id: number }[] = []) => repositories.map(({ id }) => id);
    switch (`${name} ${event.action}`) {
        case "installation created":
            await owner.installed(id);
            return "handled";
        case "installation deleted":
            await owner.uninstalled(id);
            return "handled";
        case "installation suspend":
        case "installation unsuspend":
            await owner.suspended(
                deliveryId,
                id,
                event.action === "suspend",
                Date.parse(updated_at),
            );
            return "handled";
        case "installation_repositories removed":
            await owner.repositoriesRemoved(deliveryId, id, ids(event.repositories_removed));
            return "handled";
        case "installation_repositories added":
            await owner.repositoriesAdded(deliveryId, id, ids(event.repositories_added));
            return "handled";
        default:
            return "action";
    }
}

async function handlePullRequest(deliveryId: string, event: PullRequestEvent): Promise<Result> {
    const target = locate(event, event.number);
    const isUsed =
        ACTIONS.includes(event.action) || (event.action === "edited" && event.changes?.base);
    if (!isUsed || !target) return "action";
    return target.pullRequest.changed(
        deliveryId,
        target.ref,
        snapshot(event.pull_request),
        event.action === "edited" ? event.changes?.base?.ref?.from : undefined,
    );
}

async function handleComment(deliveryId: string, event: IssueCommentEvent): Promise<Result> {
    const { action, issue, comment } = event;
    const target = locate(event, issue.number);
    if (action !== "created" || !target) return "action";
    if (!issue.pull_request || !comment.user || comment.user.type === "Bot") return "comment";
    if (comment.body.trim() !== COMMAND) return "comment";
    const { id, login } = comment.user;
    const at = Date.parse(comment.created_at);
    return target.pullRequest.commanded(deliveryId, target.ref, at, { id, login });
}

function locate({ installation, repository }: Event, number: number) {
    if (!installation) return null;
    const { id, name, owner } = repository;
    const ref: PullRequestRef = {
        installationId: installation.id,
        repository: { id, ownerId: owner.id, name, owner: owner.login },
        number,
    };
    return { ref, pullRequest: exports.PullRequest.getByName(`${id}/${number}`) };
}

async function isSigned(env: Env, body: string, signature: string): Promise<boolean> {
    requireSettings(env, ["GITHUB_WEBHOOK_SECRET"]);
    appKey(env);
    try {
        return await verify(env.GITHUB_WEBHOOK_SECRET, body, signature);
    } catch {
        return false;
    }
}
