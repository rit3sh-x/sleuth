import type { FileContent } from "@/worker/github/github-client.ts";
import { isPackageName, isPublicRegistry } from "./npm-names.ts";

export type RegistrySettings = {
    unclear: string | null;
    everything: boolean;
    scopes: string[];
    names: string[];
};

type Found = (scope: string | null, address: string) => void;

class Unclear extends Error {}
const unclear = (): never => {
    throw new Unclear();
};

const READERS: Record<string, (text: string, found: Found, settings: RegistrySettings) => void> = {
    ".npmrc": readNpmrc,
    ".yarnrc": readYarnrc,
    ".yarnrc.yml": readYarnrcYml,
    "pnpm-workspace.yaml": readPnpmWorkspace,
    "package.json": readPackageJson,
    "bunfig.toml": readBunfig,
    ".pnpmfile.cjs": unclear,
    ".pnpmfile.mjs": unclear,
};

const MAX_LENGTH = 100_000;

export const SETTINGS_FILES = Object.keys(READERS);

export const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

export function registrySettings(
    files: { path: string; content: FileContent }[],
): RegistrySettings {
    const settings: RegistrySettings = {
        unclear: null,
        everything: false,
        scopes: [],
        names: [],
    };
    const found: Found = (scope, address) => {
        if (isPublicRegistry(address)) return;
        if (scope === null) settings.everything = true;
        else settings.scopes.push(scope.toLowerCase());
    };
    for (const { path, content } of files) {
        if (content.kind === "missing") continue;
        try {
            if (content.kind !== "text" || content.text.length > MAX_LENGTH) unclear();
            else READERS[fileName(path)]!(content.text.replace(/^\ufeff/, ""), found, settings);
        } catch (error) {
            if (!(error instanceof Unclear)) throw error;
            settings.unclear ??= path;
        }
    }
    return settings;
}

const SCOPED_REGISTRY = /^(@[^:/\s]+):registry$/i;

function registryKey(key: string, address: string, found: Found): boolean {
    const scope = SCOPED_REGISTRY.exec(key)?.[1];
    if (!scope && key.toLowerCase() !== "registry") return false;
    found(scope ?? null, address);
    return true;
}

const bare = (text: string) => text.trim().replace(/^(["'])(.*)\1$/, "$2");

function readNpmrc(text: string, found: Found): void {
    for (const line of text.split(/[\r\n]+/)) {
        if (/^\s*([;#]|$)/.test(line)) continue;
        const at = line.indexOf("=");
        if (at < 0) unclear();
        const key = bare(line.slice(0, at));
        if (key.startsWith("//")) continue;
        if (/[\\$"'[\]]/.test(key)) unclear();
        const value = bare(line.slice(at + 1));
        if (registryKey(key, value, found)) continue;
        if (key.toLowerCase() === "replace-registry-host") continue;
        if (/registr|userconfig|globalconfig|pnpmfile/i.test(key.replaceAll("-", ""))) unclear();
        if (key === "_auth" && value.includes("://")) unclear();
    }
}

function readYarnrc(text: string, found: Found): void {
    for (const line of text.split(/[\r\n]+/)) {
        if (/^\s*(#|$)/.test(line)) continue;
        const [, key, value] = /^\s*("[^"\\]+"|[^\s"\\]+)\s+(\S.*)$/.exec(line) ?? unclear();
        if (registryKey(bare(key!).replace(/:$/, ""), bare(value!), found)) continue;
        if (/registry/i.test(line)) unclear();
    }
}

function yamlSettings(text: string): Map<string, { value: string; lines: string[] }> {
    const settings = new Map<string, { value: string; lines: string[] }>();
    let current: { value: string; lines: string[] } | undefined;
    for (const line of text.split(/\r?\n/)) {
        if (/^\s*(#|$)/.test(line) || (line === "---" && settings.size === 0)) continue;
        if (/^( |- |-$)/.test(line)) {
            (current ?? unclear()).lines.push(line);
            continue;
        }
        const [, key, value = ""] =
            /^(\w[\w.-]*|"[\w.-]+"|'[\w.-]+'):(?:\s+(.*))?$/.exec(line) ?? unclear();
        if (/^[&*]/.test(value)) unclear();
        current = { value: yamlValue(value), lines: [] };
        settings.set(bare(key!), current);
    }
    return settings;
}

const yamlValue = (text: string) => bare(text.replace(/(^|\s)#.*$/, ""));

function readYarnrcYml(text: string, found: Found): void {
    for (const [key, { value }] of yamlSettings(text)) {
        if (key === "npmRegistryServer") found(null, value);
        else if (key === "npmScopes") unclear();
    }
}

const PNPM_UNCLEAR =
    /registries$|pnpmfile|^configDependencies$|^_auth|npmrcAuthFile|pnprServer|^include$/i;

function readPnpmWorkspace(text: string, found: Found): void {
    for (const [key, { value, lines }] of yamlSettings(text)) {
        if (key.toLowerCase() === "registry") {
            if (lines.length > 0) unclear();
            found(null, value);
        } else if (key === "registries") {
            if (value !== "") unclear();
            readRegistries(lines, found);
        } else if (PNPM_UNCLEAR.test(key)) unclear();
    }
}

function readRegistries(lines: string[], found: Found): void {
    const [, indent] = /^( +)/.exec(lines[0] ?? "") ?? [];
    for (const line of lines) {
        if (indent && line.startsWith(`${indent} `)) continue;
        const [, key, rest] =
            /^ +("[^"\\]+"|'[^']+'|[^\s"']+):(?:\s+(.*))?$/.exec(line) ?? unclear();
        if (!indent || !line.startsWith(indent)) unclear();
        const name = bare(key!);
        const value = yamlValue(rest ?? "");
        if (name === "default") found(null, value);
        else if (/^@[^/:]+$/.test(name)) found(name, value);
        else if (!isPublicRegistry(name)) unclear();
    }
}

function readPackageJson(text: string, found: Found, settings: RegistrySettings): void {
    let manifest: any;
    try {
        manifest = JSON.parse(text);
    } catch {
        return unclear();
    }
    if (typeof manifest !== "object" || manifest === null) unclear();
    if (
        Object.keys(manifest.pnpm ?? {}).some(
            (key) => /registry|registries/i.test(key) || PNPM_UNCLEAR.test(key),
        )
    ) {
        unclear();
    }
    const { name } = manifest;
    for (const [key, value] of Object.entries(manifest.publishConfig ?? {})) {
        const publishes: Found = (scope, address) => {
            if (scope !== null) found(scope, address);
            else if (isPackageName(name) && !isPublicRegistry(address)) {
                if (name.startsWith("@")) found(name.split("/")[0]!, address);
                else settings.names.push(name);
            }
        };
        registryKey(key, String(value), publishes);
    }
}

function readBunfig(text: string): void {
    if (/\\|"""|'''/.test(text)) unclear();
    const isComment = (line: string) => line.trimStart().startsWith("#");
    const settings = text
        .split(/[\r\n]/)
        .filter((line) => !isComment(line))
        .join("\n");
    if (/registry|scopes/i.test(settings) || (settings.trim() && !settings.includes("=")))
        unclear();
}
