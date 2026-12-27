import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useTitle } from "@/web/lib/use-title.ts";
import { BrandWithLink } from "./brand.tsx";

export const Alone = ({ children }: { children: ReactNode }) => (
    <>
        <header className="top">
            <BrandWithLink />
        </header>
        <div className="alone ground">
            <main className="message">{children}</main>
        </div>
    </>
);

const BackToReviews = () => (
    <Link className="btn" to="/">
        Back to the reviews
    </Link>
);

export function PageNotFound() {
    useTitle("Page not found");
    return (
        <Alone>
            <h1>Page not found</h1>
            <p>Sleuth has no page at this address. Check it for a typing mistake.</p>
            <BackToReviews />
        </Alone>
    );
}

export const ReviewNotOpened = ({ reload }: { reload: () => void }) => (
    <Alone>
        <div role="alert">
            <h1>This review can’t be opened</h1>
            <p>
                It doesn’t exist, its data was deleted, or GitHub didn’t confirm that you can open
                its repository.
            </p>
        </div>
        <ul>
            <li>
                Check that you are signed in to the right GitHub account. To use another one, sign
                out of Sleuth and switch to it on GitHub first.
            </li>
            <li>
                If you got access to its repository, or Sleuth was installed there, after you signed
                in, sign out and in again.
            </li>
            <li>
                If you should be able to open it, ask for access to the repository on GitHub. Then
                try again after a minute.
            </li>
        </ul>
        <button className="btn" onClick={reload}>
            Try again
        </button>
        <BackToReviews />
    </Alone>
);

export const NotDrawn = () => (
    <Alone>
        <div role="alert">
            <h1>Something went wrong</h1>
            <p>This page couldn’t be shown. Reload it to try again.</p>
        </div>
        <button className="btn" onClick={() => location.reload()}>
            Reload
        </button>
    </Alone>
);
