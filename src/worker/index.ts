import { Hono } from "hono";
import { secureHeaders } from "hono/secure-headers";
import { requireSameOrigin } from "@/worker/access/session.ts";
import { auth } from "@/worker/routes/auth.ts";
import { reviews } from "@/worker/routes/reviews.ts";
import { webhook } from "@/worker/routes/webhook.ts";
export { DailyLimit } from "@/worker/objects/daily-limit.ts";
export { Installation } from "@/worker/objects/installation.ts";
export { PullRequest } from "@/worker/objects/pull-request.ts";
export { ReviewWorkflow } from "@/worker/review/review-workflow.ts";

const app = new Hono<{ Bindings: Env }>();

const setSecureHeaders = secureHeaders({
    contentSecurityPolicy: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
    },
    referrerPolicy: "same-origin",
});

app.get("/api/health", (c) => c.json({ ok: true }));
app.route("/api/github/webhook", webhook);

app.use(
    "/api/*",
    async (c, next) => {
        await next();
        if (c.res.webSocket) return;
        await setSecureHeaders(c, async () => {});
        c.header("cache-control", "no-store");
    },
    requireSameOrigin,
);
app.route("/api/auth", auth);
app.route("/api/reviews", reviews);
app.notFound((c) => c.json({ error: "not found" }, 404));

export default app;
