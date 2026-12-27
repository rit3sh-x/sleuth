import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";

export type Draft = {
    text: string;
    sent?: { id: string; text: string } | undefined;
    sending?: boolean;
    problem?: string | undefined;
};

const NO_DRAFT: Draft = { text: "" };

type Asking = {
    review: string;
    version: string | undefined;
    lostAccess: () => void;
    drafts: Record<string, Draft>;
    setDraft: (findingId: string, change: Partial<Draft>) => void;
};

const Context = createContext<Asking | null>(null);

type Props = Omit<Asking, "drafts" | "setDraft"> & { children: ReactNode };

export function AskingAbout({ review, version, lostAccess, children }: Props) {
    const [drafts, setDrafts] = useState<Record<string, Draft>>({});
    const setDraft = useCallback((findingId: string, change: Partial<Draft>) => {
        setDrafts((drafts) => ({
            ...drafts,
            [findingId]: { ...(drafts[findingId] ?? NO_DRAFT), ...change },
        }));
    }, []);
    const value = useMemo(
        () => ({ review, version, lostAccess, drafts, setDraft }),
        [review, version, lostAccess, drafts, setDraft],
    );
    return <Context value={value}>{children}</Context>;
}

export function useAsking(findingId: string) {
    const { drafts, setDraft, ...asking } = useContext(Context)!;
    return {
        ...asking,
        draft: drafts[findingId] ?? NO_DRAFT,
        setDraft: useCallback(
            (change: Partial<Draft>) => setDraft(findingId, change),
            [findingId, setDraft],
        ),
    };
}
