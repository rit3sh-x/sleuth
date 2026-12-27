import type { FinishedReview } from "@/shared/api.ts";

type Details = NonNullable<FinishedReview["details"]>;

export const DeletionNotice = () => (
    <p>
        Data about a pull request is deleted 30 days after it closes, or at once when Sleuth is
        removed from its repository. Comments on GitHub stay. Deleted data may remain in
        Cloudflare’s recovery history for up to 30 days.
    </p>
);

export const NothingFound = ({ files }: { files: Details["files"] }) =>
    files.read === 0 ? (
        <>
            <h2>No code was read</h2>
            <p>
                Every changed file was skipped, or has no changed lines. So this review says nothing
                about whether the code is correct.
            </p>
        </>
    ) : (
        <>
            <h2>No actionable issues identified</h2>
            <p>
                Sleuth read the changed code and the code around it, and found nothing it could
                prove. That doesn’t mean the code is correct.
            </p>
        </>
    );

export function HowRead({ files }: { files?: Details["files"] | undefined }) {
    return (
        <footer className="how">
            {files && (
                <p>
                    {files.read === 0
                        ? "No changed file was read"
                        : `The code was read, not run. ${count(files.read, "changed file")} read`}
                    {files.skipped > 0 &&
                        `, ${files.skipped} skipped (lockfiles, and generated, minified, vendored or binary files)`}
                    {files.unchanged > 0 && `, ${files.unchanged} without changed lines`}.
                </p>
            )}
            <DeletionNotice />
        </footer>
    );
}

const count = (number: number, noun: string) => `${number} ${noun}${number === 1 ? "" : "s"}`;
