import type { WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import {
    aboutPullRequest,
    analysisContext,
    changesIn,
    groupFiles,
    validationContext,
} from "./context.ts";
import { diffNear } from "./diff.ts";
import { checkReport, type Finding, quotesChange, quotesOf } from "./findings.ts";
import { type Message, type Model, QuotaExhausted, type Reply, type ToolCall } from "./model.ts";
import { tooLarge } from "./outside-requests.ts";
import type { JsonQuestion, Prompts, Report, Suspect } from "./prompts.ts";
import type { ReviewedFile } from "./review-text.ts";
import type { ReviewedCode } from "./reviewed-code.ts";
import { type Read, readJson } from "./shape.ts";
import { answer, filesToRead } from "./tools.ts";
import {
    type EarlierFinding,
    linkEarlier,
    type MergedFinding,
    mergeGroups,
    type ReviewResult,
    uncompared,
} from "./tracking.ts";

const SUSPECTS_PER_GROUP = { usual: 3, likely: 4 };
const SUSPECTS_IF_MANY = { usual: 2, likely: 2 };
const MANY_GROUPS = 24;
const MAX_TURNS = 5;
const MAX_CALLS_PER_TURN = 4;
const MAX_CALLS = 12;
const MAX_DIFF_LENGTH = 12_000;
const MAX_GROUPS = 40;
const MAX_PROMPT_LENGTH = 700_000;

const ASK: WorkflowStepConfig = {
    retries: { limit: 3, delay: "20 seconds", backoff: "exponential" },
    timeout: "5 minutes",
};

type Change = {
    title: string;
    description: string;
    mergeBaseSha: string;
    files: ReviewedFile[];
};

type Tools = {
    model: Model;
    code: ReviewedCode;
    prompts: Prompts;
    waitForQuota(): Promise<void>;
    earlier(): Promise<EarlierFinding[]>;
    proving(): Promise<void>;
};

export class Cancelled extends Error {}

type Answered<T> = { value: T; neurons: number };
type Asked<T> =
    | ({ status: "answered" } & Answered<T>)
    | { status: "no code in memory" }
    | { status: "quota exhausted" };

type Turn = Pick<Reply, "text" | "calls" | "cutOff">;

type Investigated = { report: Report; read: string[] };

export async function findBugs(
    step: WorkflowStep,
    change: Change,
    tools: Tools,
): Promise<{ result: ReviewResult; suspects: number; neurons: number }> {
    const paths = change.files.flatMap(({ path, reviewed }) => (reviewed ? path : []));
    const review = new Review(step, change, tools, paths);

    const groups = paths.length > 0 ? await review.group() : [];
    const suspects: Suspect[] = [];
    for (const [index, group] of groups.entries()) {
        const found = await review.suspects(group, index + 1);
        suspects.push(
            ...worthwhile(
                found,
                groups.length > MANY_GROUPS ? SUSPECTS_IF_MANY : SUSPECTS_PER_GROUP,
            ),
        );
    }

    await tools.proving();
    const proved: Finding[] = [];
    for (const [index, suspect] of suspects.entries()) {
        const investigated = await review.investigate(suspect, index + 1);
        const finding = investigated && (await review.validate(suspect, investigated, index + 1));
        if (finding) proved.push(finding);
    }

    const result = await review.match(await review.merge(proved));
    return { result, suspects: suspects.length, neurons: review.neurons };
}

class Review {
    neurons = 0;
    readonly #step: WorkflowStep;
    readonly #change: Change;
    readonly #tools: Tools;
    readonly #paths: string[];

    constructor(step: WorkflowStep, change: Change, tools: Tools, paths: string[]) {
        this.#step = step;
        this.#change = change;
        this.#tools = tools;
        this.#paths = paths;
    }

    async group(): Promise<string[][]> {
        return this.#ask("group the files", async () => {
            const groups = groupFiles(this.#tools.code, this.#paths, MAX_GROUPS);
            if (groups.length > MAX_GROUPS) throw tooLarge();
            return { value: groups, neurons: 0 };
        });
    }

    async suspects(group: string[], number: number): Promise<Suspect[]> {
        const { code, prompts } = this.#tools;
        let context: string | undefined;
        const change = () => ({
            about: this.#about(),
            code: (context ??= analysisContext(code, group)),
        });

        const notes = await this.#ask(`analyse group ${number}`, async () => {
            const { text, neurons } = await this.#model({ messages: prompts.analyse(change()) });
            if (!text.trim()) throw new Error("The model sent no analysis");
            return { value: text, neurons };
        });

        return this.#ask(`name suspects of group ${number}`, async () => {
            const { messages, shape } = prompts.extract({ ...change(), paths: group, notes });
            const { read, neurons } = await this.#json(
                { messages, shape },
                ({ suspects }) => suspects.length > 0,
                prompts.noSuspects,
            );
            if (!read.ok) throw new Error("The model named no usable suspects");
            return { value: read.value.suspects, neurons };
        });
    }

    async investigate(suspect: Suspect, number: number): Promise<Investigated | null> {
        const { code, prompts } = this.#tools;
        const turns: Turn[] = [];
        const answers = new Map<ToolCall, string>();
        const opening = () =>
            prompts.investigate(suspect, {
                about: this.#about(),
                diff: diffNear(code.diff(suspect.file)!, suspect.line, MAX_DIFF_LENGTH),
            });
        let incomplete = false;
        for (let turn = 1; ; turn++) {
            const mustFinish = turn >= MAX_TURNS || incomplete;
            const hasLooked = turns.some(({ calls }) => calls.some((call) => this.#isLook(call)));
            if (mustFinish && !hasLooked) return null;

            const reply = await this.#ask(`investigate ${number} turn ${turn}`, async () => {
                await code.fetch(filesToRead(turns.flatMap(({ calls }) => calls)));
                const { neurons, text, calls, cutOff } = await this.#model({
                    messages: [
                        ...opening(),
                        ...this.#conversation(turns, answers),
                        ...(mustFinish && !incomplete
                            ? [{ role: "user", content: prompts.mustFinish } as const]
                            : []),
                    ],
                    tools: mustFinish
                        ? [prompts.finishTool]
                        : [...prompts.lookTools, ...(hasLooked ? [prompts.finishTool] : [])],
                });
                return { value: { text: calls.length > 0 ? "" : text, calls, cutOff }, neurons };
            });
            turns.push(reply);

            const read = hasLooked ? this.#verdict(reply) : null;
            if (read?.ok) {
                const report =
                    read.value &&
                    (await this.#withChangedLine(read.value, suspect, number, {
                        opening,
                        turns,
                        answers,
                    }));
                return report && { report, read: filesToRead(turns.flatMap(({ calls }) => calls)) };
            }
            if (!read && !mustFinish) continue;
            if (incomplete) return null;
            incomplete = true;
        }
    }

    async #withChangedLine(
        report: Report,
        suspect: Suspect,
        number: number,
        {
            opening,
            turns,
            answers,
        }: {
            opening: () => Message[];
            turns: Turn[];
            answers: Map<ToolCall, string>;
        },
    ): Promise<Report | null> {
        const { code, prompts } = this.#tools;
        return this.#ask(`find the changed line ${number}`, async () => {
            if (quotesChange(report, code)) return { value: report, neurons: 0 };
            const read = filesToRead(turns.flatMap(({ calls }) => calls));
            await code.fetch(read);
            const changes = changesIn(code, [report.cause_file, suspect.file, ...read]);
            answers.set(this.#finishCall(turns.at(-1)!)!, prompts.noChangedLine(changes));
            const reply = await this.#model({
                messages: [...opening(), ...this.#conversation(turns, answers)],
                tools: [prompts.finishTool],
            });
            const verdict = this.#verdict(reply);
            return { value: verdict?.ok ? verdict.value : null, neurons: reply.neurons };
        });
    }

    async validate(
        suspect: Suspect,
        { report, read }: Investigated,
        number: number,
    ): Promise<Finding | null> {
        const { code, prompts } = this.#tools;
        return this.#ask(`validate ${number}`, async () => {
            const quoted = [report.cause_file, ...report.path.map(({ file }) => file)];
            await code.fetch(
                quoted.map((file) => code.named(file)),
                { needed: true },
            );
            const finding = checkReport(report, code);
            if (!finding) return { value: null, neurons: 0 };

            const places = new Map<string, number[]>();
            for (const { file, line } of [finding.cause, ...finding.path]) {
                places.set(file, [...(places.get(file) ?? []), line]);
            }
            const { file, line, quote } = finding.cause;
            await code.fetch(read);
            const messages = prompts.validate(
                {
                    ...report,
                    cause_file: file,
                    cause_line: line,
                    cause_quote: quote,
                    path: quotesOf(finding).path,
                },
                {
                    about: this.#about(),
                    diff: diffNear(code.diff(file)!, line, MAX_DIFF_LENGTH),
                    code: validationContext(code, places, { changed: suspect.file, read }),
                },
            );
            const first = await this.#model({ messages });
            let { neurons } = first;
            let confirmed = isConfirmed(first);
            if (confirmed === null) {
                const second = await this.#model({
                    messages: [...messages, ...again(first, prompts.noVerdict)],
                });
                neurons += second.neurons;
                confirmed = isConfirmed(second);
            }
            return { value: confirmed ? finding : null, neurons };
        });
    }

    async merge(findings: Finding[]): Promise<MergedFinding[]> {
        if (findings.length < 2) return mergeGroups(findings, [])!;
        const groups = await this.#compare(
            "merge",
            () => this.#tools.prompts.merge(findings),
            ({ groups }) => {
                const numbers = groups.map(({ reports }) => reports);
                return mergeGroups(findings, numbers) ? numbers : null;
            },
        );
        return mergeGroups(findings, groups ?? [])!;
    }

    async match(findings: MergedFinding[]): Promise<ReviewResult> {
        const earlier = (await this.#step.do("list earlier findings", () =>
            this.#tools.earlier(),
        )) as EarlierFinding[];
        if (findings.length === 0 || earlier.length === 0)
            return linkEarlier(findings, earlier, [])!;
        const matches = await this.#compare(
            "match",
            () => this.#tools.prompts.match(findings, earlier),
            ({ matches }) => {
                const same = matches.filter((match) => match.same);
                return linkEarlier(findings, earlier, same) ? same : null;
            },
        );
        return matches ? linkEarlier(findings, earlier, matches)! : uncompared(findings);
    }

    async #compare<T, R>(
        name: string,
        question: () => JsonQuestion<T>,
        use: (reply: T) => R | null,
    ): Promise<R | null> {
        try {
            return await this.#ask(
                name,
                async () => {
                    const { read, neurons } = await this.#json(
                        question(),
                        (reply) => use(reply) !== null,
                        this.#tools.prompts.unusable,
                    );
                    return { value: read.ok ? use(read.value) : null, neurons };
                },
                { needsCode: false },
            );
        } catch (error) {
            if (error instanceof Cancelled) throw error;
            return null;
        }
    }

    async #ask<T>(
        name: string,
        work: () => Promise<Answered<T>>,
        { needsCode = true } = {},
    ): Promise<T> {
        const { code } = this.#tools;
        for (let time = 1; ; time++) {
            let ran = false;
            const asked = (await this.#step.do(
                time === 1 ? name : `${name} (${time})`,
                ASK,
                async () => {
                    ran = true;
                    code.requests.begin(name);
                    const result = await this.#attempt(work, needsCode);
                    return result as { status: "no code in memory" };
                },
            )) as Asked<T>;
            if (asked.status === "answered") {
                this.neurons += asked.neurons;
                return asked.value;
            }
            if (asked.status === "quota exhausted") {
                await this.#tools.waitForQuota();
                continue;
            }
            if (ran) await code.load(this.#step, this.#change);
        }
    }

    async #attempt<T>(work: () => Promise<Answered<T>>, needsCode: boolean): Promise<Asked<T>> {
        if (needsCode && !this.#tools.code.ready) return { status: "no code in memory" };
        try {
            return { status: "answered", ...(await work()) };
        } catch (error) {
            if (error instanceof QuotaExhausted) return { status: "quota exhausted" };
            throw error;
        }
    }

    async #model(question: Parameters<Model["ask"]>[0]): Promise<Reply> {
        const length = question.messages.reduce((sum, { content }) => sum + content.length, 0);
        if (length > MAX_PROMPT_LENGTH) throw tooLarge();
        return this.#tools.model.ask(question);
    }

    async #json<T>(
        asked: JsonQuestion<T>,
        isUsable: (reply: T) => boolean,
        advice: string,
    ): Promise<{ read: Read<T>; neurons: number }> {
        const readReply = ({ text, cutOff }: Reply): Read<T> =>
            cutOff ? { ok: false, missing: [] } : readJson(asked.shape, text);
        const first = await this.#model(asked);
        const read = readReply(first);
        if (read.ok && isUsable(read.value)) return { read, neurons: first.neurons };
        const messages = read.ok ? [...asked.messages, ...again(first, advice)] : asked.messages;
        const second = await this.#model({ ...asked, messages, isRetry: true });
        return { read: readReply(second), neurons: first.neurons + second.neurons };
    }

    #about(): string {
        return aboutPullRequest(this.#tools.code, { ...this.#change, paths: this.#paths });
    }

    #isLook = ({ function: { name } }: ToolCall): boolean =>
        this.#tools.prompts.lookTools.some((tool) => tool.name === name);

    #conversation(turns: Turn[], answers: Map<ToolCall, string>): Message[] {
        const { code, prompts } = this.#tools;
        const messages: Message[] = [];
        let looked = 0;
        for (const { text, calls } of turns) {
            if (calls.length === 0) {
                messages.push({ role: "assistant", content: text });
                messages.push({ role: "user", content: prompts.mustUseTool });
                continue;
            }
            const hadLooked = looked > 0;
            messages.push({ role: "assistant", content: "", tool_calls: calls });
            for (const [index, call] of calls.entries()) {
                let content: string;
                if (call.function.name === prompts.finishTool.name) {
                    const read = this.#verdict({ calls: [call], cutOff: false, text: "" });
                    content =
                        answers.get(call) ??
                        (hadLooked && read && !read.ok
                            ? prompts.incomplete(read.missing)
                            : prompts.mustLookFirst);
                } else if (index >= MAX_CALLS_PER_TURN || looked >= MAX_CALLS) {
                    content = "Not done: that is more than one investigation may look up";
                } else {
                    looked++;
                    content = answers.get(call) ?? answer(code, call).text;
                    answers.set(call, content);
                }
                messages.push({ role: "tool", tool_call_id: call.id, content });
            }
        }
        return messages;
    }

    #finishCall = ({ calls }: Turn): ToolCall | undefined =>
        calls.find(({ function: { name } }) => name === this.#tools.prompts.finishTool.name);

    #verdict(turn: Turn): Read<Report | null> | null {
        const { verdict, report } = this.#tools.prompts;
        const finish = this.#finishCall(turn);
        if (!finish) return null;
        const isBug = readJson(verdict, finish.function.arguments);
        if (!isBug.ok) return isBug;
        if (!isBug.value.is_bug) return { ok: true, value: null };
        return readJson(report, finish.function.arguments);
    }
}

function worthwhile(suspects: Suspect[], most: { usual: number; likely: number }): Suspect[] {
    const rated = (wanted: Suspect["likelihood"]) =>
        suspects.filter(({ likelihood }) => likelihood === wanted);
    const high = rated("high").slice(0, most.likely);
    const chosen = [...high, ...rated("medium")].slice(0, Math.max(high.length, most.usual));
    return chosen.length > 0 ? chosen : suspects.slice(0, 1);
}

const again = ({ text }: Reply, content: string): Message[] => [
    ...(text ? [{ role: "assistant", content: text } as const] : []),
    { role: "user", content },
];

function isConfirmed({ text, cutOff }: Reply): boolean | null {
    if (cutOff) return null;
    const last = [...text.matchAll(/VERDICT:\W*(CONFIRMED|REJECTED)/g)].at(-1);
    return last ? last[1] === "CONFIRMED" : null;
}
