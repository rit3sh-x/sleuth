import { useCallback, useEffect, useRef, useState } from "react";
import type { ReviewList } from "@/shared/api.ts";

type State = {
    access: "unknown" | "signed in" | "signed out";
    list?: ReviewList;
    unreachable: boolean;
};

const REFRESH_MS = 60_000;

export function useReviewList() {
    const [state, setState] = useState<State>({ access: "unknown", unreachable: false });
    const latest = useRef(0);

    const reload = useCallback(async () => {
        const request = ++latest.current;
        const next = await load();
        if (request !== latest.current) return;
        setState((state) => (next === "unreachable" ? { ...state, unreachable: true } : next));
    }, []);

    useEffect(() => {
        const refresh = () => {
            if (document.visibilityState === "visible") void reload();
        };
        void reload();
        const timer = setInterval(refresh, REFRESH_MS);
        document.addEventListener("visibilitychange", refresh);
        return () => {
            latest.current++;
            clearInterval(timer);
            document.removeEventListener("visibilitychange", refresh);
        };
    }, [reload]);

    return { ...state, reload };
}

async function load(): Promise<State | "unreachable"> {
    try {
        const response = await fetch("/api/reviews");
        if (response.status === 401) return { access: "signed out", unreachable: false };
        if (!response.ok) return "unreachable";
        return { access: "signed in", list: await response.json(), unreachable: false };
    } catch {
        return "unreachable";
    }
}
