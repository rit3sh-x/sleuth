import { Octokit } from "@octokit/core";
import {
    deleteToken,
    exchangeWebFlowCode,
    getWebFlowAuthorizationUrl,
} from "@octokit/oauth-methods";
import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { SignInProblem } from "@/shared/api.ts";
import { currentSession, endSession, type Session, startSession } from "@/worker/access/session.ts";
import { appKey, requireSettings } from "@/worker/github/github-app.ts";
import { attempt } from "@/worker/github/github-client.ts";
import { installations } from "@/worker/objects/installations.ts";

type App = { Bindings: Env };

const STATE_COOKIE = "__Host-sign-in-state";
const STATE_ATTRIBUTES = { path: "/", secure: true, httpOnly: true, sameSite: "Lax" } as const;
const STATE_SECONDS = 10 * 60;

export const auth = new Hono<App>();

auth.get("/sign-in", (c) => {
    const app = signInApp(c.env);
    if (!app) return back(c, "unavailable");
    const state = crypto.randomUUID();
    setCookie(c, STATE_COOKIE, state, { ...STATE_ATTRIBUTES, maxAge: STATE_SECONDS });
    const { url } = getWebFlowAuthorizationUrl({
        ...app,
        state,
        redirectUrl: new URL("/api/auth/callback", c.req.url).href,
    });
    return c.redirect(url);
});

auth.get("/callback", async (c) => {
    const app = signInApp(c.env);
    if (!app) return back(c, "unavailable");
    const { state, code, error } = c.req.query();
    const expected = getCookie(c, STATE_COOKIE);
    deleteCookie(c, STATE_COOKIE, STATE_ATTRIBUTES);
    if (!expected || state !== expected) return back(c, "expired");
    if (error === "access_denied") return back(c, "cancelled");
    if (!code) return back(c, "failed");

    let person: Person;
    try {
        person = await identify(app, code);
    } catch (error) {
        console.error({ event: "sign-in failed", message: (error as Error).message });
        return back(c, "failed");
    }
    await startSession(c, person);
    return c.redirect("/");
});

auth.post("/sign-out", async (c) => {
    const session = await currentSession(c);
    endSession(c);
    if (session) {
        const told = installations(session.accountIds).map((owner) =>
            owner.signedOut(session.userId),
        );
        c.executionCtx.waitUntil(Promise.all(told));
    }
    return c.body(null, 204);
});

type SignInApp = { clientType: "github-app"; clientId: string; clientSecret: string };

type Person = Pick<Session, "userId" | "accountIds">;

const MAX_ACCOUNTS = 50;

async function identify(app: SignInApp, code: string): Promise<Person> {
    const token = await attempt("exchange the sign-in code", async () => {
        const { authentication } = await exchangeWebFlowCode({ ...app, code });
        return authentication.token;
    });
    try {
        const octokit = new Octokit({ auth: token, userAgent: "sleuth" });
        const { data: user } = await attempt("say who signed in", () =>
            octokit.request("GET /user"),
        );
        const { data } = await attempt("list the person's installations", () =>
            octokit.request("GET /user/installations", { per_page: 100 }),
        );
        const userId = Number(user.id);
        const owners = data.installations.flatMap(({ account }) =>
            account ? Number(account.id) : [],
        );
        return { userId, accountIds: [...new Set([userId, ...owners])].slice(0, MAX_ACCOUNTS) };
    } finally {
        await attempt("revoke the sign-in token", () => deleteToken({ ...app, token })).catch(
            (error: Error) => console.warn({ event: "token not revoked", message: error.message }),
        );
    }
}

function signInApp(env: Env): SignInApp | null {
    try {
        requireSettings(env, ["SESSION_SECRET", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"]);
        appKey(env);
        return {
            clientType: "github-app",
            clientId: env.GITHUB_CLIENT_ID,
            clientSecret: env.GITHUB_CLIENT_SECRET,
        };
    } catch (error) {
        console.error({ event: "sign-in unavailable", message: (error as Error).message });
        return null;
    }
}

const back = (c: Context<App>, problem: SignInProblem) => c.redirect(`/?sign-in=${problem}`);
