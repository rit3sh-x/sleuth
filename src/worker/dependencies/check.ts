import type { WorkflowStep, WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
    type FileRef,
    GitHubClient,
    GitHubError,
    type PullRequestRef,
} from "@/worker/github/github-client.ts";
import { resolvePath } from "@/worker/lib/repository-path.ts";
import type { OutsideRequests } from "@/worker/review/outside-requests.ts";
import type { ReviewedCode } from "@/worker/review/reviewed-code.ts";
import {
    type Before,
    type ChangedPackage,
    compare,
    type Comparison,
    type Lockfile,
    lockfileKind,
    mergeChanges,
    PARSERS,
    summarize,
    UnsupportedLockfile,
} from "./lockfiles.ts";
import { isStrong, lookUp, type NpmAnswer } from "./public-npm.ts";
import {
    fileName,
    registrySettings,
    type RegistrySettings,
    SETTINGS_FILES,
} from "./registry-settings.ts";
import { askSocket, type SocketAlert } from "./socket.ts";

export type DependencyCheck = {
    lockfiles: { path: string; reason: LockfileReason }[];
    packages: CheckedPackage[];
    unlisted: number;
    linksUnknown?: true;
};

export const hasNews = ({ lockfiles, packages }: DependencyCheck): boolean =>
    lockfiles.length > 0 || packages.length > 0;

export type CheckedPackage = {
    name: string | null;
    version: string | null;
    direct: boolean;
    sameVersion: boolean;
    result:
        | { status: "checked"; alerts: SocketAlert[] }
        | { status: "not checked"; reason: PackageReason };
};

export type LockfileReason =
    "unsupported" | "too large" | "unreadable" | "over the limit" | "link" | "only now";

export type PackageReason =
    | "not from npm"
    | "private registry"
    | "unclear registry"
    | "no usable hash"
    | "over the limit"
    | "npm unavailable"
    | "not on npm"
    | "different on npm"
    | "not scanned"
    | "Socket unavailable";

type File = { path: string; status: string; previousPath?: string };

type Change = {
    pullRequest: PullRequestRef;
    headSha: string;
    mergeBaseSha: string;
    files: File[];
};

const MAX_LOCKFILES = 2;
const MAX_LOOKUPS = 15;
const MAX_LOCKFILE_BYTES = 250_000;
const MAX_FOLDERS = 40;
const MAX_LISTED = 200;
const MAX_LINKS = 40;
const READ: WorkflowStepConfig = {
    retries: { limit: 1, delay: "10 seconds" },
    timeout: "1 minute",
};
const ONCE: WorkflowStepConfig = {
    retries: { limit: 0, delay: 0 },
    timeout: "1 minute",
};

export async function checkDependencies(
    step: WorkflowStep,
    env: Env,
    change: Change,
    requests: OutsideRequests,
    code: ReviewedCode,
): Promise<DependencyCheck | null> {
    const lockfiles: DependencyCheck["lockfiles"] = [];
    const affected = await step
        .do("look for affected lockfiles", READ, async () => {
            requests.begin("look for affected lockfiles");
            const linked = await linkedLockfiles(change, code);
            return { linked, leftOver: leftOverLockfiles(change, code) };
        })
        .catch(() => null);
    for (const path of affected?.linked ?? []) lockfiles.push({ path, reason: "link" });
    for (const path of affected?.leftOver ?? []) lockfiles.push({ path, reason: "only now" });
    const compared: (Comparison & { path: string })[] = [];
    let supported = 0;
    for (const file of change.files.filter(({ status }) => status !== "removed")) {
        const { path } = file;
        const kind = lockfileKind(path);
        if (kind === "unsupported") lockfiles.push({ path, reason: kind });
        else if (kind === "supported") {
            if (++supported > MAX_LOCKFILES) {
                lockfiles.push({ path, reason: "over the limit" });
                continue;
            }
            const result = await compareLockfile(step, env, change, file, supported, requests);
            if (typeof result === "string") lockfiles.push({ path, reason: result });
            else compared.push({ ...result, path });
        }
    }

    const changed = merge(compared);
    if (changed.length === 0 && lockfiles.length === 0 && affected) return null;

    const privateNames = new Set(compared.flatMap(({ privateNames }) => privateNames));
    let results = changed.map((locked): Sorted => ({
        locked,
        reason: offline(locked, privateNames),
    }));

    if (results.some(({ reason }) => !reason)) {
        const settings = await step
            .do("read registry settings", READ, () => {
                requests.begin("read registry settings");
                return readSettings(env, change, compared, requests);
            })
            .catch(() => null);
        results = results.map(({ locked, reason }) => ({
            locked,
            reason: reason ?? redirected(locked, settings),
        }));
    }

    const candidates = results.filter(({ reason }) => !reason).map(({ locked }) => locked);
    candidates.sort((a, b) => Number(b.direct) - Number(a.direct));
    const asked = candidates.slice(0, MAX_LOOKUPS) as Proven[];
    const answers = asked.length === 0 ? [] : await askBoth(step, env, asked, requests);

    const packages = results.map(({ locked, reason }): CheckedPackage => {
        const { name, version, direct, sameVersion } = locked;
        const answer = answers[asked.indexOf(locked as Proven)];
        const result = reason
            ? ({ status: "not checked", reason } as const)
            : (answer ?? ({ status: "not checked", reason: "over the limit" } as const));
        return { name, version, direct, sameVersion, result };
    });
    packages.sort((a, b) => rank(a) - rank(b));
    return {
        lockfiles,
        packages: packages.slice(0, MAX_LISTED),
        unlisted: Math.max(0, packages.length - MAX_LISTED),
        ...(!affected && { linksUnknown: true }),
    };
}

async function linkedLockfiles({ headSha, files }: Change, code: ReviewedCode): Promise<string[]> {
    const changed = new Set(files.flatMap(({ path, previousPath }) => [path, previousPath]));
    const all = await code.links();
    const links = all.filter((path) => (lockfileKind(path) !== null) !== changed.has(path));
    if (links.length === 0) return [];
    if (links.length > MAX_LINKS) throw new NonRetryableError("Too many linked lockfiles");
    const targets = await code.ask((github) =>
        github.filesAt(links.map((path) => ({ commitSha: headSha, path }))),
    );
    return links.flatMap((link, index) => {
        const target = targets[index]!;
        const path =
            target.kind === "text" && !target.text.startsWith("/")
                ? resolvePath(`${link}/../${target.text}`)?.join("/")
                : undefined;
        if (lockfileKind(link)) {
            const isCompared = path && code.has(path) && (lockfileKind(path) || !changed.has(path));
            return isCompared ? [] : link;
        }
        if (path === undefined) return [];
        if (all.some((other) => other === path || path.startsWith(`${other}/`))) return link;
        const folder = path && `${path}/`;
        const inside = [...code.paths(), ...all].filter((path) => path.startsWith(folder));
        const lockfile = inside.find((path) => lockfileKind(path));
        return lockfile ? `${link}/${lockfile.slice(folder.length)}` : [];
    });
}

function leftOverLockfiles({ files }: Change, code: ReviewedCode): string[] {
    const folderOf = (path: string) => path.slice(0, -fileName(path).length);
    const left = files.flatMap(({ path, status, previousPath }) =>
        status === "removed" ? path : status === "renamed" && previousPath ? previousPath : [],
    );
    const folders = new Set(left.filter(lockfileKind).map(folderOf));
    if (folders.size === 0) return [];
    const isNew = new Set(
        files.flatMap(({ path, status }) =>
            ["added", "renamed", "copied"].includes(status) ? path : [],
        ),
    );
    return code
        .paths()
        .filter((path) => folders.has(folderOf(path)) && lockfileKind(path) && !isNew.has(path));
}

type Sorted = { locked: ChangedPackage; reason: PackageReason | null };
type Proven = ChangedPackage & { name: string; version: string };

function rank({ result, direct }: CheckedPackage): number {
    if (result.status === "checked") return result.alerts.length > 0 ? 0 : 1;
    return direct ? 2 : 3;
}

function merge(compared: Comparison[]): ChangedPackage[] {
    const merged = new Map<string, ChangedPackage>();
    const unnamed: ChangedPackage[] = [];
    for (const locked of compared.flatMap(({ changed }) => changed)) {
        const { name, version } = locked;
        if (!name || !version) unnamed.push(locked);
        else {
            const id = `${name}@${version}`;
            merged.set(id, mergeChanges(merged.get(id), locked));
        }
    }
    return [...merged.values(), ...unnamed];
}

function offline(locked: ChangedPackage, privateNames: Set<string>): PackageReason | null {
    const { name, version, fromRegistry, integrities } = locked;
    if (!name || !version || !fromRegistry || privateNames.has(name)) return "not from npm";
    return integrities.every(isStrong) ? null : "no usable hash";
}

function redirected(
    { name }: ChangedPackage,
    settings: RegistrySettings | null,
): PackageReason | null {
    if (!settings || settings.unclear !== null) return "unclear registry";
    const scope = name!.split("/")[0]!.toLowerCase();
    return settings.everything || settings.scopes.includes(scope) || settings.names.includes(name!)
        ? "private registry"
        : null;
}

type Answer = CheckedPackage["result"];

const NPM_REASONS: Record<Exclude<NpmAnswer, "same">, PackageReason> = {
    missing: "not on npm",
    different: "different on npm",
    unavailable: "npm unavailable",
};

async function askBoth(
    step: WorkflowStep,
    env: Env,
    packages: Proven[],
    requests: OutsideRequests,
): Promise<Answer[]> {
    const found = await step
        .do("look up on npm", ONCE, async () => {
            requests.begin("look up on npm");
            await requests.count(packages.length);
            return Promise.all(
                packages.map(({ name, version, integrities }) =>
                    lookUp(name, version, integrities),
                ),
            );
        })
        .catch(() => packages.map((): NpmAnswer => "unavailable"));

    const proven = packages.filter((_, index) => found[index] === "same");
    const answers: Answer[] =
        proven.length === 0
            ? []
            : await step
                  .do("ask Socket", ONCE, async () => {
                      requests.begin("ask Socket");
                      await requests.count();
                      return askSocket(
                          proven.map(({ name, version }) => ({
                              name,
                              version,
                          })),
                          env.SOCKET_API_TOKEN,
                      );
                  })
                  .catch(() => []);

    return packages.map((locked, index) => {
        const npm = found[index]!;
        if (npm !== "same") return { status: "not checked", reason: NPM_REASONS[npm] };
        const answer = answers[proven.indexOf(locked)];
        return answer ?? { status: "not checked", reason: "Socket unavailable" };
    });
}

const connect = (env: Env, { pullRequest }: Change, { count }: OutsideRequests) =>
    GitHubClient.connect(env, pullRequest, { contents: "read" }, count);

async function compareLockfile(
    step: WorkflowStep,
    env: Env,
    change: Change,
    { path, status, previousPath }: File,
    number: number,
    requests: OutsideRequests,
): Promise<Comparison | LockfileReason> {
    const readSide = <T extends object>(
        side: string,
        ref: FileRef,
        use: (lockfile: Lockfile) => Promise<T>,
    ): Promise<T | LockfileReason> =>
        step
            .do(`read lockfile ${number} ${side}`, READ, async () => {
                requests.begin(`read lockfile ${number} ${side}`);
                return (await readLockfile(env, change, ref, use, requests)) as string;
            })
            .then((result) => result as T | LockfileReason)
            .catch((): LockfileReason => "unreadable");

    const old: FileRef = {
        commitSha: change.mergeBaseSha,
        path: previousPath ?? path,
    };
    let before: Before | null = null;
    if (status !== "added" && fileName(old.path) === fileName(path)) {
        const result = await readSide("before", old, summarize);
        if (typeof result === "string") return result;
        before = old.path === path ? result : { ...result, fingerprints: [], ids: [] };
    }
    return readSide("after", { commitSha: change.headSha, path }, (head) => compare(before, head));
}

async function readLockfile<T>(
    env: Env,
    change: Change,
    ref: FileRef,
    use: (lockfile: Lockfile) => Promise<T>,
    requests: OutsideRequests,
): Promise<T | LockfileReason> {
    const kind = fileName(ref.path);
    try {
        const github = await connect(env, change, requests);
        const file = await github.largeFile(ref, MAX_LOCKFILE_BYTES);
        if (file.kind === "cut-off") return "too large";
        if (file.kind !== "text") return "unreadable";
        return await use(PARSERS[kind]!(file.text));
    } catch (error) {
        if (error instanceof UnsupportedLockfile) return "unsupported";
        if (error instanceof GitHubError && !error.permanent) throw error;
        console.error({ event: "lockfile not read", kind });
        return "unreadable";
    }
}

async function readSettings(
    env: Env,
    change: Change,
    compared: { path: string; folders: string[] }[],
    requests: OutsideRequests,
): Promise<RegistrySettings | null> {
    const folders = new Set<string>();
    for (const { path, folders: projects } of compared) {
        for (const project of projects) {
            const parts = resolvePath(`${path}/../${project}`);
            if (!parts) return null;
            for (; ; parts.pop()) {
                folders.add(parts.join("/"));
                if (parts.length === 0) break;
            }
        }
        for (const parts = resolvePath(`${path}/..`)!; ; parts.pop()) {
            folders.add(parts.join("/"));
            if (parts.length === 0) break;
        }
    }
    if (folders.size > MAX_FOLDERS) return null;

    const refs: FileRef[] = [...folders].flatMap((folder) =>
        SETTINGS_FILES.map((name) => ({
            commitSha: change.headSha,
            path: folder ? `${folder}/${name}` : name,
        })),
    );
    for (const { path, status, previousPath } of change.files) {
        const before = previousPath ?? path;
        const isSettings = (path: string) => SETTINGS_FILES.includes(fileName(path));
        if (status !== "removed" && isSettings(path))
            refs.push({ commitSha: change.headSha, path });
        if (status !== "added" && isSettings(before)) {
            refs.push({ commitSha: change.mergeBaseSha, path: before });
        }
    }
    if (refs.length > (MAX_FOLDERS + 10) * SETTINGS_FILES.length) return null;

    const github = await connect(env, change, requests);
    const contents = await github.filesAt(refs);
    return registrySettings(refs.map(({ path }, index) => ({ path, content: contents[index]! })));
}
