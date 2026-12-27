import { isPackageName, isVersion, onPublicNpm } from "./npm-names.ts";
import { isStrong } from "./public-npm.ts";
import { fileName } from "./registry-settings.ts";

type LockedPackage = {
    name: string | null;
    version: string | null;
    source: string;
    direct: boolean;
    fromRegistry: boolean;
    integrity: string;
};

export type Lockfile = {
    packages: LockedPackage[];
    linkedNames: string[];
    folders: string[];
};

export type ChangedPackage = {
    name: string | null;
    version: string | null;
    direct: boolean;
    sameVersion: boolean;
    fromRegistry: boolean;
    integrities: string[];
};

export type Before = {
    fingerprints: string[];
    ids: string[];
    privateNames: string[];
};

export type Comparison = {
    changed: ChangedPackage[];
    privateNames: string[];
    folders: string[];
};

export class UnsupportedLockfile extends Error {}

export const PARSERS: Record<string, (text: string) => Lockfile> = {
    "package-lock.json": parseNpm,
    "pnpm-lock.yaml": parsePnpm,
};

const OTHER_LOCKFILES = new Set([
    "npm-shrinkwrap.json",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "deno.lock",
    "vlt-lock.json",
    "Cargo.lock",
    "Gemfile.lock",
    "Pipfile.lock",
    "composer.lock",
    "flake.lock",
    "go.sum",
    "gradle.lockfile",
    "mix.lock",
    "packages.lock.json",
    "pdm.lock",
    "poetry.lock",
    "pubspec.lock",
    "uv.lock",
]);
const BRANCH_LOCKFILE = /^pnpm-lock\..+\.yaml$/;

export function lockfileKind(path: string): "supported" | "unsupported" | null {
    const name = fileName(path);
    if (Object.hasOwn(PARSERS, name)) return "supported";
    return OTHER_LOCKFILES.has(name) || BRANCH_LOCKFILE.test(name) ? "unsupported" : null;
}

const idOf = ({ name, version }: LockedPackage) => (name && version ? `${name}@${version}` : null);

async function fingerprints(packages: LockedPackage[]): Promise<string[]> {
    const patterns = packages.map(addressPattern);
    const digests = new Map<string, string>();
    await Promise.all(
        [...new Set(patterns)].map(async (pattern) => {
            if (pattern !== null) digests.set(pattern, await sha256(pattern));
        }),
    );
    return packages.map((locked, index) => {
        const pattern = patterns[index]!;
        const contents = `${idOf(locked)} ${locked.integrity}`;
        if (pattern === null) return locked.fromRegistry ? contents : locked.source;
        const digest = digests.get(pattern)!;
        return isPlain(locked) ? `${contents} ${digest}` : digest;
    });
}

const isPlain = ({ name, version, integrity, source }: LockedPackage) =>
    name !== null && version !== null && /^[\w+/= -]*$/.test(integrity) && !source.includes("\0");

function addressPattern(locked: LockedPackage): string | null {
    const { name, version, integrity, source, fromRegistry } = locked;
    if ((fromRegistry && isStrong(integrity)) || !source.includes("://")) return null;
    if (!isPlain(locked)) return source;
    const pattern = source.replaceAll(name!, "\0n").replaceAll(version!, "\0v");
    return integrity ? pattern.replaceAll(integrity, "\0i") : pattern;
}

async function sha256(text: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
        "",
    );
}

function privateNames({ packages, linkedNames }: Lockfile): string[] {
    const names = new Set(linkedNames);
    for (const { name, fromRegistry } of packages) if (name && !fromRegistry) names.add(name);
    return [...names];
}

export async function summarize(lockfile: Lockfile): Promise<Before> {
    return {
        fingerprints: await fingerprints(lockfile.packages),
        ids: [...new Set(lockfile.packages.map(idOf))].filter((id) => id !== null),
        privateNames: privateNames(lockfile),
    };
}

export async function compare(before: Before | null, head: Lockfile): Promise<Comparison> {
    const known = new Set(before?.fingerprints);
    const ids = new Set(before?.ids);
    const headFingerprints = await fingerprints(head.packages);

    const changed = new Map<string, ChangedPackage>();
    for (const [index, locked] of head.packages.entries()) {
        if (known.has(headFingerprints[index]!)) continue;
        const { name, version, direct, fromRegistry, integrity } = locked;
        const id = idOf(locked);
        const change = {
            name,
            version,
            direct,
            fromRegistry,
            integrities: [integrity],
        };
        const key = id ?? headFingerprints[index]!;
        const sameVersion = id !== null && ids.has(id);
        changed.set(key, mergeChanges(changed.get(key), { ...change, sameVersion }));
    }
    return {
        changed: [...changed.values()],
        privateNames: [...new Set([...(before?.privateNames ?? []), ...privateNames(head)])],
        folders: head.folders,
    };
}

export function mergeChanges(a: ChangedPackage | undefined, b: ChangedPackage): ChangedPackage {
    if (!a) return b;
    return {
        ...a,
        direct: a.direct || b.direct,
        sameVersion: a.sameVersion || b.sameVersion,
        fromRegistry: a.fromRegistry && b.fromRegistry,
        integrities: [...new Set([...a.integrities, ...b.integrities])],
    };
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"];

function parseNpm(text: string): Lockfile {
    let lock: unknown;
    try {
        lock = JSON.parse(text);
    } catch {
        throw new UnsupportedLockfile("not JSON");
    }
    if (!isObject(lock) || ![2, 3].includes(lock.lockfileVersion as number)) {
        throw new UnsupportedLockfile("unknown version");
    }
    if (!isObject(lock.packages)) throw new UnsupportedLockfile("no packages");

    const INSTALLED = "node_modules/";
    const entries = Object.entries(lock.packages);
    const projects = new Set<string>();
    const directNames = new Set<string>();
    for (const [path, entry] of entries) {
        if (!isObject(entry)) throw new UnsupportedLockfile("unexpected entry");
        if (!isPlainPath(path)) throw new UnsupportedLockfile("unexpected path");
        if (path.includes(INSTALLED)) continue;
        if ([entry.resolved, entry.integrity, entry.link].some((value) => value !== undefined)) {
            throw new UnsupportedLockfile("a folder with a source");
        }
        projects.add(path);
        for (const field of DEPENDENCY_FIELDS) {
            if (isObject(entry[field]))
                for (const name of Object.keys(entry[field])) directNames.add(name);
        }
    }

    const packages: LockedPackage[] = [];
    const linkedNames: string[] = [];
    for (const [path, entry] of entries as [string, Json][]) {
        const at = path.lastIndexOf(INSTALLED);
        if (at < 0) continue;
        const alias = path.slice(at + INSTALLED.length);
        const { version, resolved, integrity = "" } = entry;
        const name = entry.name ?? alias;
        if (entry.link !== undefined) {
            const isFolder = typeof resolved === "string" && projects.has(resolved);
            if (entry.link !== true || !isFolder || entry.integrity !== undefined) {
                throw new UnsupportedLockfile("unexpected link");
            }
            linkedNames.push(...[alias, name].filter(isPackageName));
            continue;
        }
        const wellFormed =
            isPackageName(name) && isVersion(version) && typeof integrity === "string";
        packages.push({
            name: isPackageName(name) ? name : null,
            version: isVersion(version) ? version : null,
            source: JSON.stringify([name, version, resolved, integrity]),
            direct: projects.has(path.slice(0, at).replace(/\/$/, "")) && directNames.has(alias),
            fromRegistry: wellFormed && (resolved === undefined || onPublicNpm(resolved)),
            integrity: typeof integrity === "string" ? integrity : "",
        });
    }
    if (lock.dependencies !== undefined)
        checkOldNpm(lock.dependencies, entries as [string, Json][]);
    return { packages, linkedNames, folders: [...projects] };
}

function isPlainPath(path: string): boolean {
    if (path === "") return true;
    if (path.includes("\\")) return false;
    const parts = path.split("/");
    const inside = parts.findIndex((part) => part !== "..");
    return parts.every((part, index) => {
        if (part === "" || part === "." || (part === ".." && inside >= 0 && index > inside))
            return false;
        if (part === "node_modules") return index < parts.length - 1;
        return !/^node_modules\W*$/i.test(part);
    });
}

function checkOldNpm(dependencies: unknown, entries: [string, Json][]): void {
    const known = new Map<string, Json[]>();
    for (const [path, entry] of entries) {
        const { name, version, resolved, link } = entry;
        const folder = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
        const ids = [`${name ?? folder}@${version}`, link ? `file:${resolved}` : String(resolved)];
        for (const id of ids) known.set(id, [...(known.get(id) ?? []), entry]);
    }
    const waiting = [dependencies];
    while (waiting.length > 0) {
        const listed = waiting.pop();
        if (!isObject(listed)) throw new UnsupportedLockfile("unexpected dependencies");
        for (const [name, entry] of Object.entries(listed)) {
            if (!isObject(entry)) throw new UnsupportedLockfile("unexpected dependency");
            const { version, resolved, integrity } = entry;
            const id =
                typeof version !== "string"
                    ? ""
                    : version.startsWith("npm:")
                      ? version.slice("npm:".length)
                      : isVersion(version)
                        ? `${name}@${version}`
                        : version;
            const isSame = (other: Json) =>
                (resolved === undefined || resolved === other.resolved) &&
                (integrity === undefined || integrity === other.integrity);
            if (!known.get(id)?.some(isSame)) {
                throw new UnsupportedLockfile("npm 6 would install something else");
            }
            if (entry.dependencies !== undefined) waiting.push(entry.dependencies);
        }
    }
}

const PNPM_VERSION = /^lockfileVersion: (?:'9\.0'|"9\.0"|9\.0)$/;
const PNPM_PACKAGE =
    /\n* {2}(\S[^\n]*)\n {4}resolution:(?: (\{[^\n]*\})\n|\n((?: {6}[^\n]*\n)+))((?: {4}(?:  |(?:engines|cpu|os|libc|deprecated|hasBin|bundledDependencies|peerDependencies|peerDependenciesMeta|name|version):)[^\n]*\n|\n)*)/y;
const RESOLUTION = /^\{integrity: ([\w+/=-]+(?: [\w+/=-]+)*)(?:, tarball: ([^\s,{}'"]+))?\}$/;

const refuse = (reason: string): never => {
    throw new UnsupportedLockfile(reason);
};

function parsePnpm(text: string): Lockfile {
    if (/\r(?!\n)|[\u0085\u2028\u2029]/.test(text)) refuse("unusual line break");
    const documents = `\n${text.replaceAll("\r\n", "\n")}\n`
        .split(/\n---(?=\n)/)
        .filter((document) => document.trim() !== "")
        .map(pnpmSections);
    if (documents.length === 0) refuse("empty");

    const lockfile: Lockfile = { packages: [], linkedNames: [], folders: [] };
    for (const sections of documents) {
        checkSettings(sections.get("settings") ?? "");
        const directKeys = readImporters(sections.get("importers") ?? "", lockfile);
        const keys = readPackages(sections.get("packages") ?? "", directKeys, lockfile);
        checkSnapshots(sections.get("snapshots") ?? "", keys);
    }
    return lockfile;
}

const QUOTED = `'(?:[^']|\'\')*'|"(?:[^"\\\\]|\\\\.)*"`;
const CLOSED = new RegExp(
    `^(?:${QUOTED}|[{[][^'"{}[\\]#]*(?:(?:${QUOTED})[^'"{}[\\]#]*)*[}\\]]|[^\\s'"{}[\\],|>&*!%@\`#?:-].*)$`,
);
const KEY = /^('(?:[^']|'')+'|[^\s'"{}[\],|>&*!%@`#?:-].*?):(?: (.*))?$/;
const ENDS_PLAIN = /: | #|:$/;
const USUAL =
    /( *)(?:('[^'\n]+'|\w[\w.@/()+-]*):( (?:'[^'\n]*'|\{\w+: [\w.+/=-]+\}|\{\w+: '[^'\n]*'\}|\[\w+\]|[\w^~][\w.@/()+-]*|\{\}))?|- [\w.-]+)?\n/y;

function checkLayout(document: string): number[] {
    const top: number[] = [];
    let deepest = 0;
    let text = -1;
    let isLongKey = false;
    for (let start = 0; start < document.length;) {
        const from = start;
        USUAL.lastIndex = start;
        const usual = text < 0 && !isLongKey ? USUAL.exec(document) : null;
        if (usual) {
            start = USUAL.lastIndex;
            const [whole, { length: at }, key, value] = usual as unknown as [
                string,
                string,
                string?,
                string?,
            ];
            if (whole === "\n") continue;
            if (at % 2 > 0 || at > deepest || whole.length === at + 1) refuse("unexpected spacing");
            if (at === 0) top.push(from);
            deepest = key && !value ? at + 2 : at;
            continue;
        }
        const next = document.indexOf("\n", start);
        const line = document.slice(start, next < 0 ? undefined : next);
        start += line.length + 1;
        if (line === "") continue;
        let at = line.search(/[^ ]/);
        if (text >= 0 && (at < 0 || at > text)) continue;
        text = -1;
        if (at < 0 || at % 2 > 0 || at > deepest) refuse("unexpected spacing");
        if (at === 0) top.push(from);
        let rest = line.slice(at);
        if (isLongKey !== rest.startsWith(": ")) refuse("unexpected line");
        if (isLongKey) {
            isLongKey = false;
            rest = rest.slice(2);
            if (rest === "{}") continue;
            at += 2;
        } else if (rest.startsWith("? ")) {
            isLongKey = true;
            if (!isClosed(rest.slice(2))) refuse("unexpected key");
            continue;
        }
        deepest = at;
        if (rest.startsWith("- ")) {
            rest = rest.slice(2);
            if (isClosed(rest)) continue;
            at += 2;
            deepest = at;
        }
        const [, key, value] = KEY.exec(rest) ?? refuse("unexpected line");
        if (key!.includes(" #")) refuse("unexpected key");
        if (value === undefined) deepest = at + 2;
        else if (key === "deprecated" && /^[|>]\d?[+-]?$/.test(value)) text = at;
        else if (!isClosed(value)) refuse("unexpected value");
    }
    if (isLongKey) refuse("unexpected end");
    return top;
}

const isClosed = (value: string): boolean =>
    CLOSED.test(value) && (/^['"{[]/.test(value) || !ENDS_PLAIN.test(value));

const SECTIONS = new Set([
    "lockfileVersion",
    "settings",
    "catalogs",
    "overrides",
    "packageExtensionsChecksum",
    "pnpmfileChecksum",
    "ignoredOptionalDependencies",
    "patchedDependencies",
    "importers",
    "packages",
    "snapshots",
    "time",
]);

function pnpmSections(document: string): Map<string, string> {
    const sections = new Map<string, string>();
    let supported = false;
    let last: { key: string; start: number } | undefined;
    const end = (at: number) => {
        if (last) sections.set(last.key, document.slice(last.start, at));
    };
    for (const index of checkLayout(document)) {
        const line = document.slice(index, (document.indexOf("\n", index) + 1 || Infinity) - 1);
        const [, key, value] = /^([A-Za-z]\w*):(?: (.*))?$/.exec(line) ?? refuse("unexpected line");
        if (!SECTIONS.has(key!)) refuse("unknown section");
        end(index);
        if (sections.has(key!)) refuse("repeated section");
        if (key === "lockfileVersion") supported = PNPM_VERSION.test(line);
        if (
            /^(packages|importers|settings|snapshots)$/.test(key!) &&
            value !== undefined &&
            value !== "{}"
        ) {
            refuse("unexpected section");
        }
        last = { key: key!, start: index + line.length };
    }
    end(document.length);
    if (!supported) refuse("unknown version");
    return sections;
}

function checkSettings(section: string): void {
    for (const line of section.split("\n")) {
        if (line === "" || /^ {2}\w+: (?:true|false|\d+)$/.test(line)) continue;
        if (line !== "  integrityTarget: resource") refuse("unknown setting");
    }
}

function readPackages(
    section: string,
    directKeys: Set<string>,
    { packages }: Lockfile,
): Set<string> {
    const keys = new Set<string>();
    const { length } = section.trimEnd();
    for (PNPM_PACKAGE.lastIndex = 0; PNPM_PACKAGE.lastIndex < length;) {
        const [, line, inline, block, details] =
            PNPM_PACKAGE.exec(section) ?? refuse("unexpected package");
        const key = pnpmKey(line!) ?? refuse("unexpected package");
        if (keys.has(key)) refuse("repeated package");
        keys.add(key);
        const at = key.indexOf("@", 1);
        const [name, version] = at < 0 ? [key, ""] : [key.slice(0, at), key.slice(at + 1)];
        const [, integrity = "", tarball] = RESOLUTION.exec(inline ?? "") ?? [];
        const named = isPackageName(name);
        const versioned = isVersion(version);
        if (versioned && /^ {4}(?:name|version):/m.test(details!)) refuse("two versions");
        packages.push({
            name: named ? name : null,
            version: versioned ? version : null,
            source: `${key} ${inline ?? block}`,
            direct: directKeys.has(key),
            fromRegistry:
                named &&
                versioned &&
                integrity !== "" &&
                (tarball === undefined || onPublicNpm(tarball)),
            integrity,
        });
    }
    return keys;
}

function checkSnapshots(section: string, keys: Set<string>): void {
    let place: "outside" | "after a long key" | "at a key" | "in a field" = "outside";
    for (let line of section.split("\n")) {
        if (line === "") continue;
        if (place === "after a long key") {
            if (!line.startsWith("  : ")) refuse("unexpected snapshot");
            place = "at a key";
            if (line === "  : {}") continue;
            line = `    ${line.slice(4)}`;
        }
        if (/^ {2}\S/.test(line)) {
            const isLong = line.startsWith("  ? ");
            const key = isLong
                ? unquote(line.slice(4))
                : pnpmKey(line.slice(2).replace(/ \{\}$/, ""));
            if (key === null || !keys.has(withoutPeers(key))) refuse("unexpected snapshot");
            place = isLong ? "after a long key" : "at a key";
        } else if (
            /^ {4}(?:dependencies|optionalDependencies|transitivePeerDependencies|optional):/.test(
                line,
            ) &&
            place !== "outside"
        ) {
            place = "in a field";
        } else if (!(place === "in a field" && line.startsWith("     ")))
            refuse("unexpected snapshot");
    }
}

function withoutPeers(key: string): string {
    if (!key.endsWith(")")) return key;
    let open = 0;
    for (let at = key.length - 1; at >= 0; at--) {
        if (key[at] === ")") open++;
        else if (key[at] === "(") open--;
        else if (open === 0) return key.slice(0, at + 1);
    }
    return key;
}

const IMPORTER_LINE =
    /^(?: {2}(\S.*)| {4}(\w+):(?: (.*))?| {6}(\S.*)| {8}version: (.*)| {8}specifier: .*|( {8}.*))$/;
const DEPENDENCIES =
    /^(?:dependencies|devDependencies|optionalDependencies|configDependencies|packageManagerDependencies)$/;

function readImporters(section: string, { linkedNames, folders }: Lockfile): Set<string> {
    const directKeys = new Set<string>();
    let inDependencies = false;
    let dependency = "";
    for (const text of section.split("\n")) {
        if (text === "") continue;
        const [, project, field, value, name, locked, other] =
            IMPORTER_LINE.exec(text) ?? refuse("unexpected line in a project");
        if (project) {
            const line = project.endsWith(" {}") ? project.slice(0, -3) : project;
            folders.push(pnpmKey(line) ?? refuse("unexpected project"));
            inDependencies = false;
        } else if (field) {
            inDependencies = DEPENDENCIES.test(field);
            if (
                inDependencies
                    ? value !== undefined && value !== "{}"
                    : !/^(?:dependenciesMeta|publishDirectory)$/.test(field)
            ) {
                refuse("unexpected part of a project");
            }
        } else if (!inDependencies) {
            continue;
        } else if (other) {
            refuse("unexpected line in a dependency");
        } else if (name) {
            dependency = pnpmKey(name) ?? refuse("unexpected dependency");
        } else if (locked) {
            const version = unquote(locked) ?? refuse("unexpected version");
            const linked = ["link:", "file:", "workspace:"].some((prefix) =>
                version.startsWith(prefix),
            );
            if (linked && isPackageName(dependency)) linkedNames.push(dependency);
            const peers = version.indexOf("(");
            const plain = peers < 0 ? version : version.slice(0, peers);
            directKeys.add(plain.includes("@", 1) ? plain : `${dependency}@${plain}`);
        }
    }
    return directKeys;
}

const pnpmKey = (line: string): string | null =>
    line.endsWith(":") ? unquote(line.slice(0, -1)) : null;

function unquote(text: string): string | null {
    if (text.startsWith("'")) {
        return text.length > 2 && text.endsWith("'") ? text.slice(1, -1) : null;
    }
    return text === "" || `"?{[&*!|>%@#\``.includes(text[0]!) ? null : text;
}
