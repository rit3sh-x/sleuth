import { useEffect, useRef, useState } from "react";

const STORED = "finding-keys";
const KEYS = ["j", "k", "/"];

export function useFindingKeys(actions: { move: (step: 1 | -1) => void; ask: () => boolean }) {
    const [enabled, setEnabled] = useState(() => read() !== "off");
    const latest = useRef(actions);
    useEffect(() => {
        latest.current = actions;
    });

    useEffect(() => {
        if (!enabled) return;
        const onKeyDown = (event: KeyboardEvent) => {
            const { key, target, ctrlKey, metaKey, altKey, isComposing } = event;
            if (!KEYS.includes(key) || ctrlKey || metaKey || altKey || isComposing) return;
            if (event.defaultPrevented || isTyping(target)) return;
            if (key !== "/") latest.current.move(key === "j" ? 1 : -1);
            else if (latest.current.ask()) event.preventDefault();
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [enabled]);

    return {
        enabled,
        setEnabled(enabled: boolean) {
            setEnabled(enabled);
            try {
                localStorage.setItem(STORED, enabled ? "on" : "off");
            } catch {}
        },
    };
}

function read(): string | null {
    try {
        return localStorage.getItem(STORED);
    } catch {
        return null;
    }
}

const isTyping = (target: EventTarget | null) =>
    target instanceof HTMLElement &&
    (target.isContentEditable || target.matches("input:not([type=checkbox]), textarea, select"));
