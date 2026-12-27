import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/worker/index.ts" with { type: "cf-worker" };

export default defineConfig({
    worker: {
        name: "sleuth",
        entrypoint,
        compatibilityDate: "2026-12-15",
        previewUrls: false,
        assets: {
            notFoundHandling: "single-page-application",
            runWorkerFirst: ["/api/*"],
        },
        env: {
            AI: bindings.ai(),
            GITHUB_APP_ID: bindings.text(process.env.GITHUB_APP_ID ?? ""),
            GITHUB_CLIENT_ID: bindings.text(process.env.GITHUB_CLIENT_ID ?? ""),
            DAILY_NEURON_LIMIT: bindings.text(process.env.DAILY_NEURON_LIMIT || "10000"),
            GITHUB_APP_PRIVATE_KEY: bindings.secret(),
            GITHUB_WEBHOOK_SECRET: bindings.secret(),
            ...(process.env.SOCKET_API_TOKEN ? { SOCKET_API_TOKEN: bindings.secret() } : {}),
            GITHUB_CLIENT_SECRET: bindings.secret(),
            SESSION_SECRET: bindings.secret(),
        },
        exports: {
            DailyLimit: exports.durableObject({ storage: "sqlite" }),
            Installation: exports.durableObject({ storage: "sqlite" }),
            PullRequest: exports.durableObject({ storage: "sqlite" }),
            ReviewWorkflow: exports.workflow({
                name: "review",
                defaultRetention: {
                    successRetention: "3 days",
                    errorRetention: "3 days",
                },
            }),
        },
        observability: { enabled: true, redactQueryString: true },
    },
});
