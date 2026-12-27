import { useEffect } from "react";

export function useTitle(title: string): void {
    useEffect(() => {
        document.title = `${title} · Sleuth`;
        return () => void (document.title = "Sleuth");
    }, [title]);
}
