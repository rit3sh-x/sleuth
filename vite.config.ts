import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
    resolve: { tsconfigPaths: true },
    build: { assetsInlineLimit: 0 },
    plugins: [
        react(),
        cloudflare({
            remoteBindings: false,
            types: { generate: false },
            persistState: !process.env.FRESH_STATE,
        }),
    ],
});
