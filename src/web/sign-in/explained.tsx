import type { ReactNode } from "react";
import { Icon } from "@/web/components/icon.tsx";
import { DeletionNotice } from "@/web/review/review-notes.tsx";
import { SampleComment, SampleDependencies, SampleDropped, SampleQuestion } from "./sample.tsx";

const Intro = ({ title, children }: { title: string; children: ReactNode }) => (
    <header className="intro">
        <h2>{title}</h2>
        {children}
    </header>
);

export const Explained = () => (
    <>
        <section className="part">
            <Intro title="What happens after you open a pull request">
                <p>In a repository that uses Sleuth, all of this starts by itself.</p>
            </Intro>
            <ol className="route">
                <li>
                    <span className="stop" />
                    <h3>You open it</h3>
                    <p>Or you push to it, or mark a draft as ready.</p>
                </li>
                <li className="waits">
                    <span className="marker">
                        <Icon name="wait" />
                    </span>
                    <h3>It waits for 2 minutes</h3>
                    <p>A new commit starts the wait again.</p>
                </li>
                <li>
                    <span className="stop" />
                    <h3>It reads the change</h3>
                    <p>Also the code that the change uses, and the code that uses it.</p>
                </li>
                <li>
                    <span className="stop" />
                    <h3>It checks its suspicions</h3>
                    <p>
                        It follows the likeliest ones through the code and tries to disprove them.
                    </p>
                </li>
                <li>
                    <span className="stop" />
                    <h3>It posts one review</h3>
                    <p>Up to 10 findings become comments, each on the line that causes the bug.</p>
                </li>
            </ol>
            <p className="aside">
                All reviews share a daily AI quota. When it is used up, a review waits and goes on
                by itself after the reset.
            </p>
        </section>

        <section className="part beside field">
            <Intro title="It drops what it can’t prove">
                <p>
                    A line can look wrong and still be safe. So Sleuth looks for code that already
                    prevents the failure, and then a second check tries to prove the finding wrong.
                </p>
                <p>You never see a suspicion that was dropped.</p>
            </Intro>
            <SampleDropped />
        </section>

        <section className="part beside">
            <div>
                <Intro title="On GitHub, a finding is a comment">
                    <p>
                        It says what goes wrong. The steps that prove it are here, after you sign
                        in.
                    </p>
                </Intro>
                <SampleComment />
            </div>
            <div>
                <Intro title="Here, you can ask about it">
                    <p>
                        Answers name the lines they rely on, and what couldn’t be checked. Everyone
                        who can open the repository sees them.
                    </p>
                </Intro>
                <SampleQuestion />
            </div>
        </section>

        <section className="part beside">
            <Intro title="Risky packages are listed apart from bugs">
                <p>
                    If a pull request changes an npm or pnpm lockfile, Sleuth looks up the new and
                    changed packages on npm and with Socket, a service that warns about harmful
                    ones.
                </p>
                <p>What it couldn’t check is named, and never called safe.</p>
            </Intro>
            <SampleDependencies />
        </section>

        <section className="part field">
            <Intro title="Ask for a review with a comment">
                <p className="command">
                    <code>@sleuth review</code>
                </p>
            </Intro>
            <div className="uses beside">
                <div>
                    <p>
                        Write only this, as a comment on the pull request. You need write access to
                        the repository.
                    </p>
                    <p>Pull requests from forks are never reviewed.</p>
                </div>
                <div>
                    <p>Use it to:</p>
                    <ul>
                        <li>start a review without the 2-minute wait</li>
                        <li>try again after a review failed</li>
                        <li>review a draft, which is skipped otherwise</li>
                        <li>
                            review a bot’s pull request, which otherwise only has its packages
                            checked
                        </li>
                    </ul>
                </div>
            </div>
        </section>

        <section className="part">
            <Intro title="What it doesn’t do">{null}</Intro>
            <dl className="limits">
                <div>
                    <dt>It never runs your code</dt>
                    <dd>
                        It only reads. So a finding can be wrong, and the evidence is there for you
                        to check.
                    </dd>
                </div>
                <div>
                    <dt>It never changes your code</dt>
                    <dd>It doesn’t edit files or push commits, and it never blocks merging.</dd>
                </div>
                <div>
                    <dt>It doesn’t prove that code is correct</dt>
                    <dd>
                        “No actionable issues identified” means that it found nothing it could
                        prove. There can still be bugs.
                    </dd>
                </div>
            </dl>
        </section>

        <section className="part beside">
            <Intro title="What happens to your code">
                <DeletionNotice />
            </Intro>
            <dl className="ledger">
                <div>
                    <dt>Read</dt>
                    <dd>
                        The changed code and the code around it, by an AI model that runs on
                        Cloudflare.
                    </dd>
                </div>
                <div>
                    <dt>Stored</dt>
                    <dd>
                        Details of the pull request, such as its title. Findings with the short
                        pieces of code they quote, package results, and questions with their answers
                        and who asked.
                    </dd>
                </div>
                <div>
                    <dt>Never stored</dt>
                    <dd>Whole files and full diffs.</dd>
                </div>
                <div>
                    <dt>Who can see it</dt>
                    <dd>People who can open the repository on GitHub.</dd>
                </div>
            </dl>
        </section>
    </>
);
