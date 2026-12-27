import {
    createRootRoute,
    createRoute,
    createRouter,
    Outlet,
    type SearchSchemaInput,
    useLocation,
} from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { NotDrawn, PageNotFound } from "@/web/components/alone.tsx";
import { ReviewListScreen } from "@/web/review-list/review-list.tsx";
import { useReviewList } from "@/web/review-list/use-review-list.ts";
import { ReviewScreen } from "@/web/review/review-screen.tsx";
import { SignInScreen } from "@/web/sign-in/sign-in.tsx";

const root = createRootRoute({ component: Root, errorComponent: NotDrawn });

const reviews = createRoute({
    getParentRoute: () => root,
    path: "/",
    validateSearch: ({ repository }: { repository?: string } & SearchSchemaInput) => ({
        repository: filled(repository),
    }),
    component: Reviews,
});

const review = createRoute({
    getParentRoute: () => root,
    path: "/reviews/$repositoryId/$number",
    validateSearch: ({ finding }: { finding?: string } & SearchSchemaInput) => ({
        finding: filled(finding),
    }),
    component: Review,
});

const anythingElse = createRoute({
    getParentRoute: () => root,
    path: "$",
    component: PageNotFound,
});

export const router = createRouter({
    routeTree: root.addChildren([reviews, review, anythingElse]),
    caseSensitive: true,
    parseSearch: (search) => Object.fromEntries(new URLSearchParams(search)),
    stringifySearch: (search) => {
        const given = Object.entries(search).filter(([, value]) => value !== undefined);
        return given.length > 0 ? `?${new URLSearchParams(given)}` : "";
    },
    scrollRestoration: true,
    defaultErrorComponent: NotDrawn,
    defaultNotFoundComponent: PageNotFound,
});

declare module "@tanstack/react-router" {
    interface Register {
        router: typeof router;
    }
    interface HistoryState {
        fromList?: boolean;
    }
}

const filled = (value: string | undefined) => value || undefined;

function Root() {
    const { pathname } = useLocation();
    const top = useRef<HTMLDivElement>(null);
    const last = useRef(pathname);
    useEffect(() => {
        if (last.current === pathname) return;
        last.current = pathname;
        const element = top.current!;
        element.tabIndex = -1;
        element.addEventListener("blur", () => element.removeAttribute("tabindex"), { once: true });
        element.focus({ preventScroll: true });
    }, [pathname]);
    return (
        <div ref={top} className="page">
            <Outlet />
        </div>
    );
}

function Reviews() {
    const { access, list, unreachable, reload } = useReviewList();
    if (access === "signed out") return <SignInScreen />;
    return <ReviewListScreen list={list} unreachable={unreachable} reload={reload} />;
}

function Review() {
    const { repositoryId, number } = review.useParams();
    if (!isId(repositoryId) || !isId(number)) return <PageNotFound />;
    const path = `${repositoryId}/${number}`;
    return <ReviewScreen key={path} path={path} />;
}

const isId = (text: string) => /^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text));
