import type { SignInProblem } from "@/shared/api.ts";
import { Mark } from "@/web/components/brand.tsx";
import { Explained } from "./explained.tsx";
import { SampleFinding } from "./sample.tsx";

const PROBLEMS: Record<SignInProblem, { title: string; text: string }> = {
    cancelled: {
        title: "Sign-in was cancelled",
        text: "GitHub didn’t confirm who you are, because the request was declined.",
    },
    expired: {
        title: "That sign-in has expired",
        text: "It took more than 10 minutes, or it was started in another browser. Please sign in again.",
    },
    failed: {
        title: "Sign-in didn’t work",
        text: "GitHub couldn’t confirm who you are. Please try again in a moment.",
    },
    unavailable: {
        title: "Sign-in isn’t set up yet",
        text: "The person who runs Sleuth needs to finish its settings. Reviews still appear on GitHub.",
    },
};

const isProblem = (value: string | null): value is SignInProblem =>
    value !== null && Object.hasOwn(PROBLEMS, value);

export function SignInScreen() {
    const left = new URLSearchParams(location.search).get("sign-in");
    const shown = isProblem(left) ? left : undefined;
    return (
        <main>
            <div className="sign-in">
                <div className="welcome ground">
                    <h1 className="brand">
                        <Mark />
                        Sleuth
                    </h1>
                    {shown && (
                        <div className="notice" role="alert">
                            <h2>{PROBLEMS[shown].title}</h2>
                            <p>{PROBLEMS[shown].text}</p>
                        </div>
                    )}
                    <p className="statement">
                        Reviews pull requests, and reports only bugs it can prove.
                    </p>
                    <p>Each finding shows the code that leads to the bug.</p>
                    <SignInLink />
                    <p className="who-can">Open to everyone with a GitHub account.</p>
                </div>
                <SampleFinding />
            </div>
            <Explained />
            <section className="closing ground">
                <h2>Sign in to read your reviews</h2>
                <p>
                    Sleuth only asks GitHub who you are and which accounts you can use it with, and
                    remembers that for 7 days.
                </p>
                <SignInLink />
            </section>
        </main>
    );
}

const SignInLink = () => (
    <a className="btn primary" href="/api/auth/sign-in">
        Sign in with GitHub
    </a>
);
