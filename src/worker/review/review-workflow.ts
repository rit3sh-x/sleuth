import {
    exports,
    WorkflowEntrypoint,
    type WorkflowEvent,
    type WorkflowStep,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { RunKind, Stage } from "@/shared/api.ts";
import { checkDependencies, hasNews } from "@/worker/dependencies/check.ts";
import { dependencyText } from "@/worker/dependencies/text.ts";
import {
    GitHubClient,
    GitHubError,
    MAX_COMPARED_FILES,
    type PullRequestRef,
} from "@/worker/github/github-client.ts";
import { Markdown } from "@/worker/lib/markdown.ts";
import type { PullRequest } from "@/worker/objects/pull-request.ts";
import type { Outcome, Results } from "@/worker/objects/runs.ts";
import { Cancelled, findBugs } from "./find-bugs.ts";
import { workersAi } from "./model.ts";
import { isTooLarge, OutsideRequests } from "./outside-requests.ts";
import { prompts } from "./prompts.ts";
import { checkOnlyText, reviewComments, type ReviewedFile, reviewText } from "./review-text.ts";
import { howRead } from "./review-view.ts";
import { attributeFilesFor, ReviewedCode } from "./reviewed-code.ts";
import { Attributes, skipReason, skipReasonIn } from "./skipped-files.ts";
import { NOTHING_FOUND, posted } from "./tracking.ts";

export type ReviewParams = {
    pullRequest: PullRequestRef;
    headSha: string;
    base?: string;
    kind: RunKind;
};

type Loaded =
    | {
          status: "loaded";
          mergeBaseSha: string;
          title: string;
          description: string;
          files: ReviewedFile[];
      }
    | Extract<Outcome, { status: "outdated" | "failed" }>;

const MAX_DESCRIPTION = 4_000;

type Result = Results & { outcome: Outcome };

export class ReviewWorkflow extends WorkflowEntrypoint<Env, ReviewParams> {
    override async run(event: WorkflowEvent<ReviewParams>, step: WorkflowStep): Promise<void> {
        const { repository, number } = event.payload.pullRequest;
        const runId = event.instanceId;
        const state = exports.PullRequest.getByName(`${repository.id}/${number}`);
        const requests = new OutsideRequests(state, runId);

        let result: Result;
        try {
            result = await this.#review(event, step, requests);
        } catch (error) {
            let outcome: Outcome = { status: "outdated" };
            if (!(error instanceof Cancelled)) {
                console.error({ event: "review error", runId, message: (error as Error).message });
                outcome = { status: "failed", reason: isTooLarge(error) ? "too large" : "error" };
            }
            result = { outcome, dependencies: null, findings: NOTHING_FOUND };
        }

        const { outcome, ...results } = result;
        await step.do("record the outcome", async () => {
            if ((await state.finish(runId, outcome, results)) === "unsettled") {
                console.warn({
                    event: "review unsettled",
                    runId,
                    repositoryId: repository.id,
                    number,
                });
                return;
            }
            const log = outcome.status === "failed" ? console.error : console.log;
            log({
                event: `review ${outcome.status}`,
                runId,
                repositoryId: repository.id,
                number,
                ...outcome,
            });
        });
    }

    async #review(
        event: WorkflowEvent<ReviewParams>,
        step: WorkflowStep,
        requests: OutsideRequests,
    ): Promise<Result> {
        const { pullRequest, headSha, kind } = event.payload;
        const { repository, number } = pullRequest;
        const runId = event.instanceId;
        const state = exports.PullRequest.getByName(`${repository.id}/${number}`);
        const code = new ReviewedCode(this.env, pullRequest, headSha, requests);

        const loaded = await step.do("load", async (): Promise<Loaded> => {
            if (!(await state.isCurrent(runId))) return { status: "outdated" };
            requests.begin("load");
            return permanentErrorsStop(() => this.#load(event.payload, code));
        });
        if (loaded.status !== "loaded") {
            return { outcome: loaded, dependencies: null, findings: NOTHING_FOUND };
        }

        const reached = async (stage: Stage) => {
            await step.do(`reached ${stage}`, { retries: { limit: 0, delay: 0 } }, () =>
                state.reached(runId, stage).catch((error: Error) => {
                    console.warn({ event: "stage not recorded", runId, message: error.message });
                }),
            );
        };

        await reached("dependencies");
        const dependencies = await checkDependencies(
            step,
            this.env,
            { pullRequest, headSha, ...loaded },
            requests,
            code,
        );
        if (kind === "dependency check" && !(dependencies && hasNews(dependencies))) {
            return {
                outcome: { status: "nothing to post" },
                dependencies,
                findings: NOTHING_FOUND,
            };
        }

        let findings = NOTHING_FOUND;
        if (kind === "review") {
            await reached("analysing");
            let waits = 0;
            const found = await findBugs(step, loaded, {
                model: workersAi(this.env),
                code,
                prompts,
                earlier: () => state.earlierFindings(),
                proving: () => reached("proving"),
                waitForQuota: () => this.#waitForQuota(step, runId, state, ++waits),
            });
            findings = found.result;
            const { suspects, neurons } = found;
            const { compared } = findings;
            console.log({
                event: "code reviewed",
                runId,
                suspects,
                findings: findings.found.length,
                compared,
                neurons,
            });
        }

        await reached("posting");
        const read = howRead(loaded, findings, kind);
        type Published = { outcome: Outcome; commentIds: Record<string, number> };
        const { outcome, commentIds } = await step.do("publish", () =>
            permanentErrorsStop(async (): Promise<Published> => {
                requests.begin("publish", "publishing");
                const github = await GitHubClient.connect(
                    this.env,
                    pullRequest,
                    { pull_requests: "write" },
                    requests.count,
                );
                const published = (reviewId: number): Outcome => ({
                    status: "published",
                    reviewId,
                    ...(kind === "review" && { findingCount: findings.found.length }),
                });
                const comments = reviewComments(findings);
                let reviewId = await github.findReview(runId);
                if (reviewId === null) {
                    const summary =
                        kind === "review"
                            ? reviewText({ headSha, ...loaded, findings, pullRequest })
                            : checkOnlyText(headSha);
                    const text = dependencies
                        ? Markdown.join([summary, dependencyText(dependencies)], "\n\n")
                        : summary;
                    if (!(await state.mayPost(runId, { dependencies, findings, read }))) {
                        return { outcome: { status: "outdated" }, commentIds: {} };
                    }
                    reviewId = await github.publishReview(runId, headSha, text, comments);
                }
                const outcome = published(reviewId);
                await state.finish(runId, outcome, {
                    dependencies,
                    findings: posted(findings, reviewId),
                    read,
                });
                if (comments.length === 0) return { outcome, commentIds: {} };
                const commentIds = await github.commentIds(reviewId).catch((error: Error) => {
                    console.warn({ event: "comments not found", runId, message: error.message });
                    return {};
                });
                return { outcome, commentIds };
            }),
        );
        return {
            outcome,
            dependencies,
            read,
            findings:
                outcome.status === "published"
                    ? posted(findings, outcome.reviewId, commentIds)
                    : findings,
        };
    }

    async #waitForQuota(
        step: WorkflowStep,
        runId: string,
        state: DurableObjectStub<PullRequest>,
        wait: number,
    ): Promise<void> {
        for (let time = 1; ; time++) {
            const next = await step.do(`ask for quota ${wait}.${time}`, async () => {
                const turn = await state.waitForQuota(runId);
                return turn.status === "wait"
                    ? { status: turn.status, ms: Math.max(1000, turn.at - Date.now()) }
                    : { status: turn.status, ms: 0 };
            });
            if (next.status === "cancelled") throw new Cancelled();
            if (next.status === "go") return;
            await step.sleep(`quota ${wait}.${time}`, next.ms);
        }
    }

    async #load({ headSha, base, kind }: ReviewParams, code: ReviewedCode): Promise<Loaded> {
        return code.ask(async (github): Promise<Loaded> => {
            const details = await github.pullRequest();
            if (details.headSha !== headSha || (base !== undefined && details.base !== base)) {
                return { status: "outdated" };
            }

            const tooLarge = { status: "failed", reason: "too large" } as const;
            if (details.changedFiles >= MAX_COMPARED_FILES) return tooLarge;
            const { mergeBaseSha, files } = await github.diff(details.baseSha, headSha);
            if (files.length >= MAX_COMPARED_FILES) return tooLarge;
            if (files.length < details.changedFiles) {
                throw new Error("GitHub listed fewer files than the pull request changes");
            }

            const { title, description } = details;
            const loaded = {
                status: "loaded",
                mergeBaseSha,
                title,
                description: description.slice(0, MAX_DESCRIPTION),
            } as const;
            if (kind === "dependency check") {
                return {
                    ...loaded,
                    files: files.map(({ path, status, previousPath }) => ({
                        path,
                        status,
                        previousPath,
                        reviewed: false,
                    })),
                };
            }

            const attributePaths = attributeFilesFor(files.map(({ path }) => path));
            const { kinds, small } = await github.fileKinds(
                files.flatMap(({ blobSha }) => blobSha ?? []),
                attributePaths.map((path) => ({ commitSha: headSha, path })),
            );
            const attributes = new Attributes(
                small.flatMap((file, index) =>
                    file.kind === "text" ? { path: attributePaths[index]!, text: file.text } : [],
                ),
            );
            const sorted = files.map((file): ReviewedFile => {
                const { path, status, previousPath, blobSha, patch } = file;
                const kind =
                    status === "removed" ? "text" : (blobSha && kinds.get(blobSha)) || "missing";
                const unread = kind === "text" ? undefined : kind;
                const skipped =
                    skipReason(path, attributes) ?? (patch ? skipReasonIn(patch) : undefined);
                const reviewed = !skipped && (!unread || unread === "cut-off") && Boolean(patch);
                return { path, status, previousPath, unread, skipped, reviewed };
            });
            const isUnseen = ({ skipped, unread, reviewed }: ReviewedFile, index: number) =>
                !skipped &&
                (!unread || unread === "cut-off") &&
                !reviewed &&
                files[index]!.changes > 0;
            if (sorted.some(isUnseen)) return tooLarge;

            code.keepDiff(files);
            return { ...loaded, files: sorted };
        });
    }
}

async function permanentErrorsStop<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof GitHubError && error.permanent)
            throw new NonRetryableError(error.message);
        throw error;
    }
}
