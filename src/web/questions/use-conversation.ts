import { useCallback, useEffect, useRef, useState } from "react";
import type { Conversation, NewQuestion, QuestionRefusal, ShownFinding } from "@/shared/api.ts";
import { useAsking } from "./asking.tsx";

const LOOK_MS = 30_000;

const TOO_MANY = "Too many questions are waiting for an answer. Try again once one is answered.";
const NOT_SENT = "This couldn’t be sent. Check your connection and ask again.";

export function useConversation({ id: findingId, reviewId }: ShownFinding) {
    const { review, version, lostAccess, draft, setDraft } = useAsking(findingId);
    const address = `${review}/findings/${findingId}/questions`;
    const [conversation, setConversation] = useState<Conversation>();
    const [unreachable, setUnreachable] = useState(false);
    const requests = useRef({ sent: 0, shown: 0 });

    const request = useCallback(
        async (init?: RequestInit): Promise<Response | null> => {
            const number = ++requests.current.sent;
            const response = await fetch(address, {
                signal: AbortSignal.timeout(20_000),
                ...init,
            }).catch(() => null);
            if (response?.ok) {
                const next = (await response.json().catch(() => null)) as Conversation | null;
                if (!next) return null;
                if (number > requests.current.shown) {
                    requests.current.shown = number;
                    setConversation(next);
                    setUnreachable(false);
                }
            } else if (response && [401, 403, 404].includes(response.status)) lostAccess();
            return response;
        },
        [address, lostAccess],
    );

    const read = useCallback(async () => {
        const response = await request();
        if (!response?.ok) setUnreachable(true);
    }, [request]);

    useEffect(() => void read(), [read, version]);

    const isWaiting =
        conversation?.questions.some(({ answer }) => answer.status === "waiting") ?? false;
    const lookAgain = isWaiting || unreachable;
    useEffect(() => {
        if (!lookAgain) return;
        const timer = setInterval(() => {
            if (document.visibilityState === "visible") void read();
        }, LOOK_MS);
        return () => clearInterval(timer);
    }, [lookAgain, read]);

    const quotaReturnsAt = conversation?.quotaReturnsAt ?? null;
    useEffect(() => {
        if (quotaReturnsAt === null) return;
        const timer = setTimeout(read, Math.max(1_000, quotaReturnsAt - Date.now() + 1_000));
        return () => clearTimeout(timer);
    }, [quotaReturnsAt, read]);

    const send = async (): Promise<{ id: string } | "quota exhausted" | null> => {
        const text = draft.text.trim();
        const sent = draft.sent?.text === text ? draft.sent : { id: crypto.randomUUID(), text };
        setDraft({ sent, sending: true, problem: undefined });
        const question: NewQuestion = { id: sent.id, reviewId, text };
        const response = await request({
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(question),
        });
        if (response?.ok) {
            setDraft({ text: "", sent: undefined, sending: false });
            return { id: sent.id };
        }
        const refusal = response?.status === 429 ? await refusalIn(response) : null;
        if (refusal === "quota exhausted") {
            await read();
            setDraft({ sending: false });
            return refusal;
        }
        setDraft({ sending: false, problem: refusal ? TOO_MANY : NOT_SENT });
        return null;
    };

    return { conversation, unreachable, read, send, draft, setDraft };
}

const refusalIn = (response: Response): Promise<QuestionRefusal | null> =>
    response.json().then(
        ({ error }) => error,
        () => null,
    );
