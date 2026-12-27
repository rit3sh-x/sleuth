import { visible } from "./visible.ts";

export class Markdown {
    readonly text: string;

    private constructor(text: string) {
        this.text = text;
    }

    static tag(strings: TemplateStringsArray, ...values: Value[]): Markdown {
        return new Markdown(
            strings.reduce((text, string, index) => text + render(values[index - 1]!) + string),
        );
    }

    static join(parts: Markdown[], separator: string): Markdown {
        return new Markdown(parts.map(({ text }) => text).join(separator));
    }

    static code(value: string): Markdown {
        const text = defuse(value.replace(/\s+/g, " "));
        const runs = (text.match(/`+/g) ?? []).map((run) => run.length);
        const fence = "`".repeat(Math.max(0, ...runs) + 1);
        const padding = runs.length > 0 ? " " : "";
        return new Markdown(`${fence}${padding}${text}${padding}${fence}`);
    }
}

type Value = Markdown | string | number;

export const markdown = Markdown.tag;

const render = (value: Value) => (value instanceof Markdown ? value.text : defuse(String(value)));

const BREAK = "\u200b";

function defuse(text: string): string {
    return visible(text).replace(
        /@(?=\S|$)|<(?=[a-z/!?]|$)|!(?=\[|$)|&(?=[#a-z]|$)/gi,
        `$&${BREAK}`,
    );
}
