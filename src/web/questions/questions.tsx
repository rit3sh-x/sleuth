import {
    type FormEvent,
    type KeyboardEvent,
    type RefObject,
    useEffect,
    useId,
    useRef,
    useState,
} from "react";
import {
    type Conversation,
    MAX_QUESTION_LENGTH,
    type ShownAnswer,
    type ShownFinding,
} from "@/shared/api.ts";
import { Exchange, motion } from "./exchange.tsx";
import { useConversation } from "./use-conversation.ts";

const VISIBLE_TO = "Visible to everyone who can open this repository.";
const NEARLY_FULL = 100;

type Props = { finding: ShownFinding; boxRef: RefObject<HTMLTextAreaElement | null> };

export function Questions({ finding, boxRef }: Props) {
    const { conversation, unreachable, read, send, draft, setDraft } = useConversation(finding);
    const pane = useRef<HTMLElement>(null);
    const notice = useRef<HTMLParagraphElement>(null);
    const isRefused = useRef(false);
    const [asked, setAsked] = useState<string>();
    const news = useNews(conversation);
    const { questions, quotaReturnsAt } = conversation ?? { questions: [], quotaReturnsAt: null };

    const isLoaded = conversation !== undefined;
    useEffect(() => {
        if (isLoaded) pane.current!.scrollTop = pane.current!.scrollHeight;
    }, [isLoaded]);

    const status = questions.find(({ id }) => id === asked)?.answer.status;
    useEffect(() => {
        if (!asked || !status) return;
        document
            .getElementById(`question-${asked}`)
            ?.scrollIntoView({ block: "nearest", behavior: motion() });
        if (status !== "waiting") setAsked(undefined);
    }, [asked, status]);

    useEffect(() => {
        if (quotaReturnsAt !== null && isRefused.current) notice.current?.focus();
        isRefused.current = false;
    }, [quotaReturnsAt]);

    const submit = async () => {
        if (draft.sending) return;
        if (!draft.text.trim()) return boxRef.current?.focus();
        const result = await send();
        isRefused.current = result === "quota exhausted";
        if (typeof result === "object") setAsked(result?.id);
    };

    return (
        <>
            <aside ref={pane} className="questions" aria-labelledby="questions">
                <header>
                    <h2 id="questions">Questions about this finding</h2>
                    <p>{VISIBLE_TO}</p>
                </header>
                <p role="status" className="unseen">
                    {news}
                </p>
                {unreachable && (
                    <p className="problem">
                        Questions can’t be loaded right now.{" "}
                        <button className="link" onClick={read}>
                            Try again
                        </button>
                    </p>
                )}
                {questions.length > 0 ? (
                    <ol className="chat">
                        {questions.map((question) => (
                            <Exchange
                                key={question.id}
                                question={question}
                                finding={finding}
                                askAgain={() => {
                                    setDraft({ text: question.text });
                                    boxRef.current?.focus();
                                }}
                            />
                        ))}
                    </ol>
                ) : (
                    !unreachable && (
                        <p className="none">
                            {conversation
                                ? "No questions yet. Try asking why an existing check doesn’t prevent this, " +
                                  "or how to reproduce it."
                                : "Loading questions…"}
                        </p>
                    )
                )}
            </aside>
            <div className="ask">
                {quotaReturnsAt === null ? (
                    <Box
                        boxRef={boxRef}
                        text={draft.text}
                        sending={draft.sending ?? false}
                        problem={draft.problem}
                        change={(text) => setDraft({ text, problem: undefined })}
                        submit={submit}
                    />
                ) : (
                    <p ref={notice} tabIndex={-1}>
                        <strong>Quota exhausted.</strong> You can ask questions again when the daily
                        quota resets.
                    </p>
                )}
            </div>
        </>
    );
}

type BoxProps = {
    boxRef: RefObject<HTMLTextAreaElement | null>;
    text: string;
    sending: boolean;
    problem: string | undefined;
    change: (text: string) => void;
    submit: () => void;
};

function Box({ boxRef, text, sending, problem, change, submit }: BoxProps) {
    const id = useId();
    const left = MAX_QUESTION_LENGTH - text.length;

    const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Escape") event.currentTarget.blur();
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            submit();
        }
    };
    const onSubmit = (event: FormEvent) => {
        event.preventDefault();
        submit();
    };

    return (
        <form onSubmit={onSubmit}>
            <p role="alert" className="problem">
                {problem}
            </p>
            <p id={id} className="visible-to">
                {VISIBLE_TO}
            </p>
            <textarea
                ref={boxRef}
                aria-label="Ask about this finding"
                aria-describedby={id}
                aria-keyshortcuts="Control+Enter Meta+Enter"
                placeholder="Ask about this finding"
                rows={1}
                maxLength={MAX_QUESTION_LENGTH}
                value={text}
                readOnly={sending}
                onChange={({ target }) => change(target.value)}
                onKeyDown={onKeyDown}
            />
            <button className="btn primary" aria-disabled={sending}>
                {sending ? "Asking…" : "Ask"}
            </button>
            <p className="hint">
                {left <= NEARLY_FULL ? (
                    `${left} characters left`
                ) : (
                    <>
                        <kbd>Ctrl</kbd> or <kbd>⌘</kbd> with <kbd>Enter</kbd> sends
                    </>
                )}
            </p>
        </form>
    );
}

function useNews(conversation: Conversation | undefined): string {
    const [news, setNews] = useState("");
    const waiting = useRef(new Set<string>());
    useEffect(() => {
        if (!conversation) return;
        for (const { id, answer } of conversation.questions) {
            if (answer.status === "waiting") {
                waiting.current.add(id);
                setNews("Waiting for an answer");
            } else if (waiting.current.delete(id)) setNews(spoken(answer));
        }
    }, [conversation]);
    return news;
}

function spoken(answer: ShownAnswer): string {
    if (answer.status !== "answered") return "The question couldn’t be answered";
    const text = answer.parts.map((part) =>
        "text" in part
            ? part.text
            : "file" in part
              ? `${part.file} line ${part.line}`
              : part.notFound,
    );
    const notChecked = answer.notChecked ? ` Not checked: ${answer.notChecked}` : "";
    return `Sleuth answered: ${text.join("")}${notChecked}`;
}
