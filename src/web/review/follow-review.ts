import type { Review } from "@/shared/api.ts";

export type Followed = {
    access: "unknown" | "open" | "signed out" | "not found";
    review?: Review;
    questions?: string | undefined;
    live: boolean;
    unreachable: boolean;
};

const PING_MS = 30_000;
const ANSWER_MS = 10_000;
const GRACE_MS = 5_000;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;

export function followReview(
    address: string,
    update: (change: (state: Followed) => Followed) => void,
): () => void {
    let socket: WebSocket | null = null;
    let failures = 0;
    let current = 0;
    let version: string | undefined;
    let announced: string | undefined;
    let reading = false;
    let retry: number | undefined;
    let ping: number | undefined;
    let deadline: number | undefined;
    let grace: number | undefined;

    const set = (change: Partial<Followed>) => update((state) => ({ ...state, ...change }));

    const disconnect = () => {
        current++;
        clearTimeout(retry);
        clearInterval(ping);
        clearTimeout(deadline);
        const old = socket;
        socket = null;
        old?.close();
    };

    const isVisible = () => document.visibilityState === "visible";

    const tryLater = () => {
        disconnect();
        notLiveSoon();
        const delay =
            Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** failures++) * (1 + Math.random());
        retry = window.setTimeout(connect, delay);
    };

    const notLiveSoon = () => {
        grace ??= window.setTimeout(() => set({ live: false }), GRACE_MS);
    };

    const isLive = () => {
        clearTimeout(grace);
        grace = undefined;
        set({ live: true });
    };

    const read = async (attempt: number): Promise<boolean> => {
        reading = true;
        do {
            announced = undefined;
            const answer = await request(address);
            if (attempt !== current) return false;
            if (answer === "unreachable") {
                reading = false;
                set({ unreachable: true });
                tryLater();
                return false;
            }
            if (typeof answer === "string") {
                stop();
                update(() => ({ access: answer, live: true, unreachable: false }));
                return false;
            }
            version = answer.version;
            set({ access: "open", review: answer, unreachable: false, questions: version });
        } while (announced !== undefined && !isSameReview(announced, version));
        if (announced !== undefined) set({ questions: (version = announced) });
        reading = false;
        return true;
    };

    const connect = async () => {
        disconnect();
        notLiveSoon();
        const attempt = current;
        if (!(await read(attempt))) return;
        const url = new URL(`${address}/live`, location.href);
        url.protocol = url.protocol.replace("http", "ws");
        const opened = new WebSocket(url);
        socket = opened;
        const answerDue = () => {
            clearTimeout(deadline);
            deadline = window.setTimeout(tryLater, ANSWER_MS);
        };
        answerDue();
        opened.onopen = () => {
            if (socket !== opened) return;
            ping = window.setInterval(() => {
                opened.send("ping");
                answerDue();
            }, PING_MS);
        };
        opened.onmessage = ({ data }) => {
            if (socket !== opened) return;
            clearTimeout(deadline);
            isLive();
            if (data === "pong") return void (failures = 0);
            if (reading) announced = data;
            else if (version === undefined || !isSameReview(data, version)) void read(attempt);
            else if (data !== version) set({ questions: (version = data) });
        };
        opened.onclose = () => {
            if (socket === opened) tryLater();
        };
    };

    const onVisible = () => {
        if (isVisible()) return void connect();
        disconnect();
        clearTimeout(grace);
        grace = undefined;
    };

    const stop = () => {
        disconnect();
        clearTimeout(grace);
        document.removeEventListener("visibilitychange", onVisible);
        window.removeEventListener("online", onVisible);
    };

    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onVisible);
    void connect();
    return stop;
}

const isSameReview = (a: string, b: string) => a.split("/")[0] === b.split("/")[0];

type Refusal = Exclude<Followed["access"], "unknown" | "open">;
const REFUSALS: Record<number, Refusal> = {
    401: "signed out",
    404: "not found",
};

async function request(address: string): Promise<Review | Refusal | "unreachable"> {
    try {
        const response = await fetch(address, { signal: AbortSignal.timeout(20_000) });
        if (response.ok) return await response.json();
        return REFUSALS[response.status] ?? "unreachable";
    } catch {
        return "unreachable";
    }
}
