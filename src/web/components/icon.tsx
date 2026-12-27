import type { ReactNode } from "react";

const SHAPES = {
    High: <path d="M8 1.5 15 14H1z" fill="currentColor" />,
    Medium: (
        <>
            <path
                d="M8 1.5 14.5 8 8 14.5 1.5 8z"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
            />
            <path d="M8 1.5v13L1.5 8z" fill="currentColor" />
        </>
    ),
    Low: <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="2" />,
    done: <path d="m3 8.5 3.2 3.2L13 4.8" fill="none" stroke="currentColor" strokeWidth="2" />,
    wait: (
        <>
            <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M8 4.5V8l2.5 1.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </>
    ),
    ended: <path d="M3.5 8h9" stroke="currentColor" strokeWidth="2" />,
    alert: (
        <>
            <path d="M8 2 14.5 13.5h-13z" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M8 6.5v3m0 1v1.5" stroke="currentColor" strokeWidth="1.5" />
        </>
    ),
    now: <circle cx="8" cy="8" r="5" fill="currentColor" />,
    stop: <path d="m4 4 8 8m0-8-8 8" stroke="currentColor" strokeWidth="2" />,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof SHAPES;

export function Icon({ name }: { name: IconName }) {
    return (
        <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            {SHAPES[name]}
        </svg>
    );
}
