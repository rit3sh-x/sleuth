import { dailyLimit, type Turn } from "@/worker/objects/daily-limit.ts";
import type { Shape } from "./shape.ts";

export interface Model {
    ask(question: Question): Promise<Reply>;
}

export type Message =
    | { role: "system" | "user" | "assistant"; content: string }
    | { role: "assistant"; content: ""; tool_calls: ToolCall[] }
    | { role: "tool"; tool_call_id: string; content: string };

export type ToolCall = {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
};

export type Tool = { name: string; description: string; arguments: Shape<object> };

type Question = {
    messages: Message[];
    tools?: Tool[];
    shape?: Shape<unknown>;
    isRetry?: boolean;
    maxTokens?: number;
};

export type Reply = {
    text: string;
    calls: ToolCall[];
    cutOff: boolean;
    neurons: number;
};

export class QuotaExhausted extends Error {
    constructor() {
        super("There is no AI quota left today");
        this.name = "QuotaExhausted";
    }
}

const MODEL = "@cf/google/gemma-4-26b-a4b-it";
const MAX_REPLY_TOKENS = 2500;
const TEMPERATURE = 0.1;
const RETRY_TEMPERATURE = 0.6;

const NEURONS = { in: 0.009091, out: 0.027273 };
const CHARACTERS_PER_TOKEN = 3.2;

const estimate = (messages: Message[], maxTokens: number) =>
    (messages.reduce((sum, { content }) => sum + content.length, 0) / CHARACTERS_PER_TOKEN) *
        NEURONS.in +
    maxTokens * NEURONS.out;

const QUOTA_USED_UP = ["4006", "3036"];

function readError(error: unknown): { code: string | undefined; isQuota: boolean } {
    const { code, message } = Object(error) as { code?: unknown; message?: unknown };
    const [, number, text = ""] =
        /^(?:\w*Error: )*(?:([3-9]\d{3})\b:? ?)?(.*)/.exec(String(message ?? "")) ?? [];
    const known = /^[3-9]\d{3}$/.test(String(code)) ? String(code) : number;
    const isQuota =
        QUOTA_USED_UP.includes(known ?? "") ||
        /^you have used up your daily free allocation/i.test(text);
    return { code: known, isQuota };
}

export const workersAi = (env: Env): Model => ({
    async ask({ messages, tools, shape, isRetry = false, maxTokens = MAX_REPLY_TOKENS }) {
        const input = {
            messages,
            ...(tools && {
                tools: tools.map(({ name, description, arguments: { schema } }) => ({
                    type: "function",
                    function: { name, description, parameters: schema },
                })),
            }),
            ...(shape && {
                response_format: { type: "json_schema", json_schema: shape.schema },
            }),
            temperature: isRetry ? RETRY_TEMPERATURE : TEMPERATURE,
            max_tokens: maxTokens,
            chat_template_kwargs: { enable_thinking: false },
        };
        const limit = dailyLimit();
        const estimated = estimate(messages, maxTokens);
        const taken = await limit.take(estimated);
        if (!taken) throw new QuotaExhausted();
        const settle = (neurons: number) =>
            limit.settle(taken.day, estimated, neurons).catch(() => {});

        let output: unknown;
        try {
            output = await env.AI.run(MODEL, input as Ai_Cf_Google_Gemma_4_26B_A4B_It_Input);
        } catch (error) {
            const { code, isQuota } = readError(error);
            if (isQuota) {
                await settle(0);
                await limit.refused();
                throw new QuotaExhausted();
            }
            if (code) await settle(0);
            throw new Error(`Workers AI failed${code ? ` (code ${code})` : ""}`);
        }
        const { usage } = (output ?? {}) as { usage?: { neurons?: unknown } };
        const neurons = Number(usage?.neurons ?? estimated) || 0;
        await settle(neurons);
        return reply(output, neurons);
    },
});

export async function askForTurn(
    env: Env,
    runId: string,
    review: { paused: boolean; since: number },
): Promise<Turn> {
    const turn = await dailyLimit().turn(runId, review);
    if (turn.status !== "go" || !turn.waited) return turn;
    try {
        await workersAi(env).ask({
            messages: [{ role: "user", content: "Reply with OK." }],
            maxTokens: 5,
        });
    } catch (error) {
        if (error instanceof QuotaExhausted) return dailyLimit().turn(runId, review);
    }
    return turn;
}

function reply(output: unknown, neurons: number): Reply {
    const { choices } = (output ?? {}) as {
        choices?: {
            message?: { content?: unknown; tool_calls?: unknown };
            finish_reason?: unknown;
        }[];
    };
    const choice = choices?.[0];
    if (!choice?.message) throw new Error("Workers AI sent a reply without a message");
    const { content, tool_calls } = choice.message;
    return {
        text: typeof content === "string" ? content : "",
        calls: Array.isArray(tool_calls) ? tool_calls.map(toolCall) : [],
        cutOff: choice.finish_reason === "length",
        neurons,
    };
}

function toolCall(call: any, index: number): ToolCall {
    const { name, arguments: given } = call?.function ?? {};
    return {
        id: String(call?.id ?? `call-${index}`),
        type: "function",
        function: {
            name: String(name ?? ""),
            arguments: typeof given === "string" ? given : JSON.stringify(given ?? {}),
        },
    };
}
