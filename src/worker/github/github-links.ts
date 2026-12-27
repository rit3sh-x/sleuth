import type { PostedComment } from "@/worker/review/tracking.ts";
import type { PullRequestRef } from "./github-client.ts";

export const pullUrl = ({ repository, number }: PullRequestRef): string =>
    `https://github.com/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/pull/${number}`;

export const reviewUrl = (ref: PullRequestRef, reviewId: number): string =>
    `${pullUrl(ref)}#pullrequestreview-${reviewId}`;

export const commentUrl = (ref: PullRequestRef, { reviewId, commentId }: PostedComment): string =>
    commentId === null ? reviewUrl(ref, reviewId) : `${pullUrl(ref)}#discussion_r${commentId}`;
