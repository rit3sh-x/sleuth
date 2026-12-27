import { useCallback, useEffect, useState } from "react";
import { type Followed, followReview } from "./follow-review.ts";

export function useReview(path: string): Followed & { reload: () => void } {
    const [state, setState] = useState<Followed>({
        access: "unknown",
        live: true,
        unreachable: false,
    });
    const [attempt, setAttempt] = useState(0);
    useEffect(() => followReview(`/api/reviews/${path}`, setState), [path, attempt]);
    const reload = useCallback(() => setAttempt((attempt) => attempt + 1), []);
    return { ...state, reload };
}
