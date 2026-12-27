import { exports } from "cloudflare:workers";
import { Hono } from "hono";
import { MAX_QUESTION_LENGTH, type NewQuestion, type ReviewList } from "@/shared/api.ts";
import { requireSession, type Session } from "@/worker/access/session.ts";
import { readText } from "@/worker/lib/read-text.ts";
import { installations } from "@/worker/objects/installations.ts";
import type { Viewer } from "@/worker/objects/live-connections.ts";

export const reviews = new Hono<{ Bindings: Env; Variables: Session }>();

reviews.use(requireSession);

reviews.get("/", async (c) => {
    const lists = await Promise.all(
        installations(c.var.accountIds).map((installation) =>
            installation.reviewsFor(c.var.userId),
        ),
    );
    const reply: ReviewList = {
        reviews: lists.flatMap(({ reviews }) => reviews).sort((a, b) => b.changedAt - a.changedAt),
        incomplete: lists.some(({ incomplete }) => incomplete),
    };
    return c.json(reply);
});

reviews.get("/:repositoryId{[0-9]+}/:number{[0-9]+}", async (c) => {
    const [repositoryId, number] = [
        Number(c.req.param("repositoryId")),
        Number(c.req.param("number")),
    ];
    const admissions = await Promise.all(
        installations(c.var.accountIds).map((owner) =>
            owner.admissionFor(c.var.userId, repositoryId, number),
        ),
    );
    const admission = admissions.find((admission) => admission !== null);
    const review =
        admission &&
        (await exports.PullRequest.getByName(`${repositoryId}/${number}`).review(admission));
    return review ? c.json(review) : c.notFound();
});

const QUESTIONS =
    "/:repositoryId{[0-9]+}/:number{[0-9]+}/findings/:findingId{[0-9a-f-]{36}}/questions";

reviews.get(QUESTIONS, async (c) => {
    const { repositoryId, number, findingId } = c.req.param();
    const asker = await askerFor(c.var, Number(repositoryId), Number(number));
    const conversation =
        asker &&
        (await exports.PullRequest.getByName(
            `${Number(repositoryId)}/${Number(number)}`,
        ).conversation(asker.admission, findingId, c.var.userId));
    return conversation ? c.json(conversation) : c.notFound();
});

reviews.post(QUESTIONS, async (c) => {
    const { repositoryId, number, findingId } = c.req.param();
    const asker = await askerFor(c.var, Number(repositoryId), Number(number));
    if (!asker) return c.notFound();
    const question = newQuestion(await readText(c.req.raw.body, MAX_BODY_BYTES).catch(() => null));
    if (!question) return c.json({ error: "not a question" }, 400);
    const { admission, username } = asker;
    const { userId } = c.var;
    const pullRequest = exports.PullRequest.getByName(`${Number(repositoryId)}/${Number(number)}`);
    const result = await pullRequest.ask(admission, { userId, username }, findingId, question);
    if (result === null) return c.notFound();
    if (result !== "asked") return c.json({ error: result }, 429);
    const conversation = await pullRequest.conversation(admission, findingId, userId);
    return conversation ? c.json(conversation, 202) : c.notFound();
});

async function askerFor({ userId, accountIds }: Session, repositoryId: number, number: number) {
    const answers = await Promise.all(
        installations(accountIds).map((owner) => owner.askerFor(userId, repositoryId, number)),
    );
    return answers.find((answer) => answer !== null) ?? null;
}

const MAX_BODY_BYTES = 6 * MAX_QUESTION_LENGTH + 500;

function newQuestion(body: string | null): NewQuestion | null {
    let sent: Partial<Record<keyof NewQuestion, unknown>>;
    try {
        sent = Object(JSON.parse(body ?? ""));
    } catch {
        return null;
    }
    const { id, reviewId, text } = sent;
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) return null;
    if (typeof reviewId !== "number" || !Number.isSafeInteger(reviewId)) return null;
    if (typeof text !== "string" || !text.trim() || text.length > MAX_QUESTION_LENGTH) return null;
    return { id, reviewId, text: text.trim() };
}

reviews.get("/:repositoryId{[0-9]+}/:number{[0-9]+}/live", async (c) => {
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
        return c.json({ error: "expected a WebSocket" }, 426);
    }
    const { userId, endsAt } = c.var;
    const [repositoryId, number] = [
        Number(c.req.param("repositoryId")),
        Number(c.req.param("number")),
    ];
    const answers = await Promise.all(
        installations(c.var.accountIds).map((owner) => owner.watch(userId, repositoryId, number)),
    );
    const allowed = answers.find((answer) => answer !== null);
    if (!allowed) return c.notFound();
    const { admission, until } = allowed;
    const viewer: Viewer = { userId, sessionEnds: endsAt, until };
    const response = await exports.PullRequest.getByName(`${repositoryId}/${number}`).fetch(
        "https://pull-request/live",
        { headers: { upgrade: "websocket", admission, viewer: JSON.stringify(viewer) } },
    );
    if (response.webSocket) return response;
    return response.status === 429 ? c.json({ error: "too many connections" }, 429) : c.notFound();
});
