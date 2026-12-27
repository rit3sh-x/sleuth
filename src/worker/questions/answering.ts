import type { Message, Model, Reply, ToolCall } from "@/worker/review/model.ts";
import { isTooLarge } from "@/worker/review/outside-requests.ts";
import type { Asked, Prompts } from "@/worker/review/prompts.ts";
import type { ReviewedCode } from "@/worker/review/reviewed-code.ts";
import { answer as lookUp, filesToRead, shorten } from "@/worker/review/tools.ts";
import { type Answer, isCited, readAnswer } from "./read-answer.ts";

const MAX_LOOKUPS = 5;
const MAX_READ = 24_000;
const MAX_TURNS = 7;
const MAX_CALLS = 10;
const MAX_REPLY_TOKENS = 1500;

const CUT_OFF = "The answer was cut off before its end.";

type Tools = { model: Model; code: ReviewedCode; prompts: Prompts };

export class Answering {
    neurons = 0;
    lookups = 0;
    readonly #asked: Asked;
    readonly #tools: Tools;
    readonly #messages: Message[];
    #calls: ToolCall[] = [];
    readonly #missed: string[] = [];
    readonly #shown = new Map<string, Set<number>>();
    #read = 0;
    #turns = 0;
    #mustAnswer = false;
    #corrected = false;

    constructor(asked: Asked, tools: Tools) {
        this.#asked = asked;
        this.#tools = tools;
        this.#messages = tools.prompts.question.ask(asked, MAX_LOOKUPS);
    }

    async next(): Promise<Answer | "more" | "none"> {
        const { model, prompts } = this.#tools;
        if (this.#calls.length > 0) await this.#look();
        const isLast =
            this.lookups >= MAX_LOOKUPS || this.#read >= MAX_READ || this.#turns >= MAX_TURNS - 2;
        if (isLast && !this.#mustAnswer) {
            this.#mustAnswer = true;
            this.#messages.push({
                role: "user",
                content: prompts.question.mustAnswer,
            });
        }
        const reply = await model.ask({
            messages: this.#messages,
            maxTokens: MAX_REPLY_TOKENS,
            ...(!this.#mustAnswer && { tools: prompts.lookTools }),
        });
        this.#turns++;
        this.neurons += reply.neurons;
        if (reply.calls.length > 0 && !this.#mustAnswer) {
            this.#calls = reply.calls.slice(0, MAX_CALLS);
            return "more";
        }
        return this.#take(reply);
    }

    #take({ text, cutOff }: Reply): Answer | "more" | "none" {
        const answer = readAnswer(text, {
            steps: this.#asked.steps,
            shown: this.#shown,
            exists: (path) => this.#tools.code.has(path),
            cutOff,
        });
        if (!isCited(answer) && !this.#corrected) {
            this.#corrected = true;
            if (text) this.#messages.push({ role: "assistant", content: text });
            this.#messages.push({
                role: "user",
                content: this.#tools.prompts.question.mustCite,
            });
            return "more";
        }
        if (answer.parts.length === 0 && !answer.notChecked) return "none";
        const notChecked = [
            ...(answer.notChecked ? [answer.notChecked] : []),
            ...(this.#missed.length > 0
                ? [`These lookups weren’t possible: ${[...new Set(this.#missed)].join(", ")}.`]
                : []),
            ...(cutOff ? [CUT_OFF] : []),
        ].join("\n");
        return { ...answer, notChecked: notChecked || null };
    }

    async #look(): Promise<void> {
        const { code, prompts } = this.#tools;
        const calls = this.#calls;
        const allowed = this.#read < MAX_READ ? calls.slice(0, MAX_LOOKUPS - this.lookups) : [];
        let readable = true;
        try {
            await code.lookUp(filesToRead(allowed), {
                quoted: [...new Set(this.#asked.steps.map(({ file }) => file))],
                search: allowed.some(({ function: { name } }) => name === "search_code"),
            });
        } catch (error) {
            if (!isPermanent(error)) throw error;
            readable = false;
        }
        this.#messages.push({
            role: "assistant",
            content: "",
            tool_calls: calls,
        });
        for (const [index, call] of calls.entries()) {
            let content: string;
            if (index >= allowed.length) content = prompts.question.tooManyLookups;
            else if (!readable) content = prompts.question.unreadable;
            else {
                const shown = shorten(lookUp(code, call), Math.max(0, MAX_READ - this.#read));
                content = shown.text;
                for (const { file, line } of shown.lines) {
                    this.#shown.set(file, (this.#shown.get(file) ?? new Set()).add(line));
                }
            }
            if (index >= allowed.length || !readable) this.#missed.push(describe(call));
            this.#read += content.length;
            this.#messages.push({
                role: "tool",
                tool_call_id: call.id,
                content,
            });
        }
        this.lookups += allowed.length;
        this.#calls = [];
    }
}

const isPermanent = (error: unknown): boolean =>
    (error as { permanent?: unknown }).permanent === true || isTooLarge(error);

function describe({ function: { name, arguments: json } }: ToolCall): string {
    let given: Record<string, unknown> = {};
    try {
        given = Object(JSON.parse(json));
    } catch {}
    const wanted = [given.path, given.text].find((value) => typeof value === "string") ?? "";
    const what = (wanted as string).replace(/\s+/g, " ").slice(0, 120);
    return what ? `${name === "search_code" ? "a search for " : ""}“${what}”` : "an unknown lookup";
}
