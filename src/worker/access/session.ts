import type { Context } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";

type App = { Bindings: Env };

const COOKIE = "__Host-session";
const ATTRIBUTES = {
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "Strict",
} as const;
const WEEK_SECONDS = 7 * 24 * 60 * 60;

export async function startSession(
    c: Context<App>,
    { userId, accountIds }: Pick<Session, "userId" | "accountIds">,
): Promise<void> {
    const endsAt = Math.floor(Date.now() / 1000) + WEEK_SECONDS;
    const value = `${userId}.${endsAt}.${accountIds.join("-")}`;
    await setSignedCookie(c, COOKIE, value, c.env.SESSION_SECRET, {
        ...ATTRIBUTES,
        maxAge: WEEK_SECONDS,
    });
}

export function endSession(c: Context<App>): void {
    deleteCookie(c, COOKIE, ATTRIBUTES);
}

export type Session = {
    userId: number;
    endsAt: number;
    accountIds: number[];
};

export async function currentSession<E extends App>(c: Context<E>): Promise<Session | null> {
    if (!c.env.SESSION_SECRET) return null;
    const value = await getSignedCookie(c, c.env.SESSION_SECRET, COOKIE);
    const [, userId, expiresAt, accounts] =
        /^(\d+)\.(\d+)\.(\d+(?:-\d+)*)$/.exec(value || "") ?? [];
    if (!userId || !accounts) return null;
    const session = {
        userId: Number(userId),
        endsAt: Number(expiresAt) * 1000,
        accountIds: accounts.split("-").map(Number),
    };
    return session.endsAt > Date.now() ? session : null;
}

export const requireSession = createMiddleware<App & { Variables: Session }>(async (c, next) => {
    const session = await currentSession(c);
    if (!session) return c.json({ error: "signed out" }, 401);
    c.set("userId", session.userId);
    c.set("endsAt", session.endsAt);
    c.set("accountIds", session.accountIds);
    await next();
});

export const requireSameOrigin = createMiddleware<App>(async (c, next) => {
    const readOnly = ["GET", "HEAD"].includes(c.req.method) && !c.req.header("upgrade");
    if (!readOnly && c.req.header("origin") !== new URL(c.req.url).origin) {
        return c.json({ error: "wrong origin" }, 403);
    }
    await next();
});
