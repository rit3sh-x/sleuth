import { readText } from "@/worker/lib/read-text.ts";

export type NpmAnswer = "same" | "different" | "missing" | "unavailable";

const TIMEOUT_MS = 5_000;
const MAX_REPLY_BYTES = 500_000;

const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
const WEAKER = /^sha(?:1|256|384)-[A-Za-z0-9+/]+={0,2}$/;

const hashes = (integrity: unknown): string[] =>
    typeof integrity === "string" ? integrity.split(/\s+/).filter(Boolean) : [];

const strongHashes = (integrity: unknown) => hashes(integrity).filter((hash) => SHA512.test(hash));

export const isStrong = (integrity: string): boolean =>
    strongHashes(integrity).length > 0 &&
    hashes(integrity).every((hash) => SHA512.test(hash) || WEAKER.test(hash));

export async function lookUp(
    name: string,
    version: string,
    integrities: string[],
): Promise<NpmAnswer> {
    try {
        const url = `https://registry.npmjs.org/${name}/${encodeURIComponent(version)}`;
        const response = await fetch(url, {
            headers: { accept: "application/json", "user-agent": "sleuth" },
            redirect: "manual",
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (response.status !== 200) {
            await response.body?.cancel();
            return response.status === 404 ? "missing" : "unavailable";
        }
        const text = await readText(response.body, MAX_REPLY_BYTES);
        if (text === null) return "unavailable";
        const found = JSON.parse(text);
        const published = strongHashes(found?.dist?.integrity);
        const same =
            found?.name === name &&
            found.version === version &&
            integrities.every(
                (integrity) =>
                    isStrong(integrity) &&
                    strongHashes(integrity).every((hash) => published.includes(hash)),
            );
        return same ? "same" : "different";
    } catch {
        return "unavailable";
    }
}
