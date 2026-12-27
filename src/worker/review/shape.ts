export type Shape<T> = {
    schema: object;
    read(value: unknown, name: string, missing: string[]): T | undefined;
};

export type Read<T> = { ok: true; value: T } | { ok: false; missing: string[] };

export function readJson<T>(shape: Shape<T>, json: string): Read<T> {
    const missing: string[] = [];
    const value = shape.read(parse(json), "", missing);
    if (value === undefined || missing.length > 0) {
        return { ok: false, missing: missing.length > 0 ? missing : ["valid JSON"] };
    }
    return { ok: true, value };
}

function parse(json: string): unknown {
    try {
        return JSON.parse(json.trim().replace(/^```(?:json)?|```$/g, ""));
    } catch {
        return undefined;
    }
}

type Notes = { description?: string };

const wrong = (name: string, missing: string[]): undefined => {
    missing.push(name || "valid JSON");
};

export const text = (notes: Notes = {}): Shape<string> => ({
    schema: { type: "string", ...notes },
    read: (value, name, missing) =>
        typeof value === "string" && value.trim() ? value : wrong(name, missing),
});

export const optionalText = (notes: Notes = {}): Shape<string> => ({
    schema: { type: "string", ...notes },
    read: (value) => (typeof value === "string" ? value : ""),
});

export const lineNumber = (notes: Notes = {}): Shape<number> => ({
    schema: { type: "integer", ...notes },
    read(value, name, missing) {
        const number = typeof value === "string" && value.trim() ? Number(value) : value;
        return typeof number === "number" && Number.isSafeInteger(number) && number > 0
            ? number
            : wrong(name, missing);
    },
});

export const yesOrNo = (notes: Notes = {}): Shape<boolean> => ({
    schema: { type: "boolean", ...notes },
    read(value, name, missing) {
        const said = typeof value === "string" ? value.trim().toLowerCase() : value;
        if (said === true || said === "true") return true;
        return said === false || said === "false" ? false : wrong(name, missing);
    },
});

export const loosely = (text: string): string =>
    text
        .trim()
        .replace(/^\.?\/+/, "")
        .toLowerCase();

export const oneOf = <const T extends string>(
    options: readonly T[],
    notes: Notes = {},
): Shape<T> => ({
    schema: { type: "string", enum: options, ...notes },
    read(value, name, missing) {
        if (typeof value !== "string") return wrong(name, missing);
        const exact = options.find((option) => option === value);
        const similar = exact ? [] : options.filter((option) => loosely(option) === loosely(value));
        return exact ?? (similar.length === 1 ? similar[0]! : wrong(name, missing));
    },
});

export const numberOf = (titles: string[]): Shape<number> => ({
    schema: { type: "string", enum: titles.map((title, index) => `${index + 1}: ${title}`) },
    read(value, name, missing) {
        const number =
            typeof value === "string" ? /^\s*(\d{1,4})\s*(?::|$)/.exec(value)?.[1] : value;
        return number === undefined
            ? wrong(name, missing)
            : lineNumber().read(number, name, missing);
    },
});

export const otherwise = <T>(shape: Shape<T>, usual: T): Shape<T> => ({
    schema: shape.schema,
    read: (value, name) => shape.read(value, name, []) ?? usual,
});

export const list = <T>(
    item: Shape<T>,
    {
        strict = false,
        isNone = () => false,
        ...notes
    }: Notes & {
        strict?: boolean;
        isNone?: (item: unknown) => boolean;
        minItems?: number;
        maxItems?: number;
    } = {},
): Shape<T[]> => ({
    schema: { type: "array", items: item.schema, ...notes },
    read(value, name, missing) {
        const items = typeof value === "string" ? parse(value) : value;
        if (!Array.isArray(items)) return wrong(name, missing);
        if (strict && items.length < (notes.minItems ?? 0)) return wrong(name, missing);
        const usable = items.flatMap((each, index) => {
            const problems: string[] = [];
            const read = item.read(each, `${name}[${index}]`, problems);
            if (strict) missing.push(...problems);
            return read === undefined || problems.length > 0 ? [] : [read];
        });
        return usable.length === 0 && !items.every(isNone) ? wrong(name, missing) : usable;
    },
});

export const fields = <T extends object>(
    shapes: { [K in keyof T]: Shape<T[K]> },
    { optional = [] as (keyof T)[] } = {},
): Shape<T> => {
    const names = Object.keys(shapes) as (keyof T & string)[];
    return {
        schema: {
            type: "object",
            properties: Object.fromEntries(names.map((name) => [name, shapes[name].schema])),
            required: names.filter((name) => !optional.includes(name)),
        },
        read(value, name, missing) {
            if (typeof value !== "object" || value === null || Array.isArray(value)) {
                return wrong(name, missing);
            }
            const read = names.map((field) => [
                field,
                shapes[field].read(
                    (value as Record<string, unknown>)[field],
                    name ? `${name}.${field}` : field,
                    missing,
                ),
            ]);
            return Object.fromEntries(read) as T;
        },
    };
};
