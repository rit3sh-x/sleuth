export type SignInProblem = "cancelled" | "expired" | "failed" | "unavailable";

export type ReviewStatus =
    | { status: "waiting"; for?: WaitReason }
    | { status: "running"; paused?: true }
    | { status: "published" }
    | { status: "nothing to post" }
    | { status: "outdated" }
    | { status: "failed"; reason: FailureReason }
    | { status: "cancelled"; reason: CancelReason }
    | { status: "skipped"; reason: SkipReason };

export type WaitReason = "quota" | "turn";

export type FailureReason = "too large" | "error";

export type CancelReason =
    "new commit" | "new base" | "closed" | "suspended" | SkipReason | "replaced by a review";

export type SkipReason = "draft" | "fork";

export type RunKind = "review" | "dependency check";

export type ListedReview = {
    repository: { id: number; owner: string; name: string };
    number: number;
    title: string;
    kind: RunKind;
    state: ReviewStatus;
    findingCount: number | null;
    severities: Record<Severity, number> | null;
    filesRead: number | null;
    dependencies: { alerts: number; allChecked: boolean } | null;
    lastRunAt: number | null;
    changedAt: number;
};

export type ReviewList = {
    reviews: ListedReview[];
    incomplete: boolean;
};

export const STAGES = ["reading", "dependencies", "analysing", "proving", "posting"] as const;
export type Stage = (typeof STAGES)[number];

export type Severity = "High" | "Medium" | "Low";

export type Review = {
    repository: { owner: string; name: string };
    number: number;
    title: string;
    url: string;
    version: string;
    latest: {
        kind: RunKind;
        state: ReviewStatus;
        headSha: string;
        base: string | null;
        stage: Stage | null;
    };
    finished: FinishedReview | null;
    newerCheck: {
        headSha: string;
        base: string | null;
        url: string;
        dependencies: ShownDependencies;
    } | null;
};

export type FinishedReview = {
    kind: RunKind;
    headSha: string;
    base: string | null;
    url: string;
    details: {
        findings: ShownFinding[];
        notFound: ShownFinding[];
        compared: boolean;
        dependencies: ShownDependencies | null;
        files: { read: number; skipped: number; unchanged: number };
    } | null;
};

export type ShownFinding = {
    id: string;
    reviewId: number | null;
    headSha: string;
    title: string;
    severity: Severity;
    trigger: string;
    actual: string;
    expected: string;
    assumes: string | null;
    foundBefore: boolean;
    commentUrl: string | null;
    steps: EvidenceStep[];
};

export type EvidenceStep = {
    file: string;
    line: number;
    change: "added" | "removed" | null;
    quote: string;
    shows: string | null;
    url: string | null;
};

export type ShownDependencies = {
    packages: {
        name: string | null;
        version: string | null;
        sameVersion: boolean;
        alerts: { text: string; severity: string }[];
        notChecked: string | null;
    }[];
    lockfiles: { path: string; notChecked: string }[];
    unlisted: number;
    linksUnknown?: true;
};

export const MAX_QUESTION_LENGTH = 1_000;

export type Conversation = {
    questions: ShownQuestion[];
    quotaReturnsAt: number | null;
};

export type ShownQuestion = {
    id: string;
    askedBy: string;
    mine: boolean;
    askedAt: number;
    reviewId: number | null;
    headSha: string;
    base: string | null;
    text: string;
    answer: ShownAnswer;
};

export type ShownAnswer =
    | { status: "waiting" }
    | { status: "answered"; parts: AnswerPart[]; notChecked: string | null }
    | { status: "failed" }
    | { status: "quota exhausted" };

export type AnswerPart = { text: string } | Citation | { notFound: string };

export type Citation = {
    file: string;
    line: number;
    step: number | null;
    url: string | null;
};

export type NewQuestion = {
    id: string;
    reviewId: ShownFinding["reviewId"];
    text: string;
};

export type QuestionRefusal = "quota exhausted" | "too many questions";
