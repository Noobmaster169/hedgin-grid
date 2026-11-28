import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { proxiedOrigin } from "./src/lib/devProxy";

// `npm run dev:web` proxies the API to a running bot (BOT_URL, default the bot's config port 8788)
const bot = process.env.BOT_URL ?? "http://127.0.0.1:8788";

export default defineConfig({
  root: __dirname,
  plugins: [react(), tailwindcss()],
  build: { outDir: "dist", emptyOutDir: true },
  server: {
    cors: false,
    proxy: {
      "/api": {
        target: bot,
        changeOrigin: true,
        // present only this page's own requests as the bot's page; other origins pass through and are refused
        configure: (proxy) =>
          proxy.on("proxyReq", (proxyReq, req) => {
            const o = proxiedOrigin(req.headers.origin, req.headers.host, bot);
            if (o) proxyReq.setHeader("origin", o);
          }),
      },
    },
  },
});
