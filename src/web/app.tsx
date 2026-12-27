import { RouterProvider } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { router } from "./router.tsx";

export function App() {
    const [visit, setVisit] = useState(0);
    const [isLeft, setIsLeft] = useState(false);
    useEffect(() => {
        let left = false;
        const leave = () => {
            left = true;
            flushSync(() => setIsLeft(true));
        };
        const comeBack = ({ persisted }: PageTransitionEvent) => {
            if (!persisted && !left) return;
            left = false;
            flushSync(() => {
                setVisit((visit) => visit + 1);
                setIsLeft(false);
            });
        };
        window.addEventListener("pagehide", leave);
        window.addEventListener("pageshow", comeBack);
        return () => {
            window.removeEventListener("pagehide", leave);
            window.removeEventListener("pageshow", comeBack);
        };
    }, []);
    return isLeft ? null : <RouterProvider key={visit} router={router} />;
}
