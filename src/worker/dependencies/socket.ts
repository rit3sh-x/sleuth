import { SocketPurlClient } from "@socketsecurity/sdk";

export type SocketAlert = { type: string; severity: string };

export type SocketAnswer =
    | { status: "checked"; alerts: SocketAlert[] }
    | { status: "not checked"; reason: "not scanned" | "Socket unavailable" };

type Package = { name: string; version: string };

const TIMEOUT_MS = 10_000;
const MAX_ALERTS = 20;

const UNSCANNED = ["pendingScan", "notFound", "missingTarball"];

export async function askSocket(
    packages: Package[],
    apiToken: string | undefined,
): Promise<SocketAnswer[]> {
    const unavailable = packages.map((): SocketAnswer => ({
        status: "not checked",
        reason: "Socket unavailable",
    }));
    try {
        const client = new SocketPurlClient({
            retries: 0,
            timeout: TIMEOUT_MS,
            ...(apiToken && { apiToken }),
        });
        const components = packages.map((locked) => ({ purl: purlOf(locked) }));
        const reply = await client.batchPackageFetch(
            { components },
            { alerts: true, compact: true, purlErrors: true },
        );
        if (!reply.success) {
            console.error({ event: "Socket failed", status: reply.status });
            return unavailable;
        }
        const rows = new Map<string, Row[]>();
        const failed = new Set<string | null>();
        for (const row of reply.data as Row[]) {
            if (row._type === "purlError") failed.add(packageOf(row.value?.inputPurl));
            if (row._type !== undefined) continue;
            const id = rowId(row);
            rows.set(id, [...(rows.get(id) ?? []), row]);
        }
        const ids = packages.map(({ name, version }) => `${name}@${version}`);
        const isUnclear = [...failed].some((id) => id === null || !ids.includes(id));
        return ids.map((id) => {
            const answered = answer(rows.get(id) ?? []);
            const isClean = answered.status === "checked" && answered.alerts.length === 0;
            return isClean && (isUnclear || failed.has(id)) ? NOT_SCANNED : answered;
        });
    } catch {
        console.error({ event: "Socket failed", status: "unusable reply" });
        return unavailable;
    }
}

const NOT_SCANNED: SocketAnswer = {
    status: "not checked",
    reason: "not scanned",
};

const purlOf = ({ name, version }: Package) =>
    `pkg:npm/${name.replace("@", "%40")}@${encodeURIComponent(version)}`;

function packageOf(purl: unknown): string | null {
    const [, id] = /^pkg:npm\/([^?#]+)/i.exec(String(purl)) ?? [];
    try {
        return id ? decodeURIComponent(id) : null;
    } catch {
        return null;
    }
}

type Row = {
    _type?: unknown;
    value?: { inputPurl?: unknown };
    type?: unknown;
    namespace?: unknown;
    name?: unknown;
    version?: unknown;
    alerts?: unknown;
};

function rowId({ type, namespace, name, version }: Row): string {
    if (type !== "npm") return "";
    const scope = namespace ? `@${String(namespace).replace(/^@|^%40/, "")}/` : "";
    return `${scope}${name}@${version}`;
}

function answer(rows: Row[]): SocketAnswer {
    const alerts = rows.flatMap((row) => (Array.isArray(row.alerts) ? row.alerts : [null]));
    const unusable = (alert: any) =>
        typeof alert?.type !== "string" || UNSCANNED.includes(alert.type);
    if (rows.length === 0 || alerts.some(unusable)) {
        return NOT_SCANNED;
    }
    const shown = new Map<string, SocketAlert>();
    for (const { type, severity, action } of alerts) {
        if (action === "ignore" || action === "monitor") continue;
        const alert = {
            type: type.slice(0, 60),
            severity: String(severity ?? "unknown").slice(0, 20),
        };
        shown.set(JSON.stringify(alert), alert);
    }
    return {
        status: "checked",
        alerts: [...shown.values()].slice(0, MAX_ALERTS),
    };
}
