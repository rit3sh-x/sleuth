const UNITS = [
    ["day", 86_400_000],
    ["hour", 3_600_000],
    ["minute", 60_000],
] as const;

const format = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

export function timeAgo(time: number, now = Date.now()): string {
    const age = now - time;
    if (age > 30 * 86_400_000) {
        return `on ${new Date(time).toLocaleDateString("en", { dateStyle: "medium" })}`;
    }
    const [unit, size] = UNITS.find(([, size]) => age >= size) ?? [];
    return unit ? format.format(-Math.floor(age / size), unit) : "just now";
}

export function timeAt(time: number, now = Date.now()): string {
    const date = new Date(time);
    const clock = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" } as const;
    if (date.toDateString() === new Date(now).toDateString()) {
        return `at ${date.toLocaleTimeString("en", clock)}`;
    }
    return `on ${date.toLocaleString("en", { year: "numeric", month: "short", day: "numeric", ...clock })}`;
}
