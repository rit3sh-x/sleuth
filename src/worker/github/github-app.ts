import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/core";

const PKCS8_HEADER = "-----BEGIN PRIVATE KEY-----";

export const appAuth = (env: Env) => createAppAuth(appKey(env));

export const appOctokit = (env: Env) =>
    new Octokit({
        authStrategy: createAppAuth,
        auth: appKey(env),
        userAgent: "sleuth",
    });

export function requireSettings(env: Env, names: (keyof Env)[]): void {
    for (const name of names) {
        if (!env[name]) throw new Error(`${name} is not set`);
    }
}

export function appKey(env: Env) {
    requireSettings(env, ["GITHUB_APP_ID"]);
    return {
        appId: env.GITHUB_APP_ID,
        privateKey: privateKey(env.GITHUB_APP_PRIVATE_KEY),
    };
}

function privateKey(value: string | undefined): string {
    const key = value?.replaceAll("\\n", "\n").trim();
    if (!key?.startsWith(PKCS8_HEADER)) {
        throw new Error(
            `GITHUB_APP_PRIVATE_KEY must be a PKCS#8 key, starting with "${PKCS8_HEADER}". ` +
                "Convert the file from GitHub with `openssl pkcs8 -topk8 -nocrypt`.",
        );
    }
    return key;
}
