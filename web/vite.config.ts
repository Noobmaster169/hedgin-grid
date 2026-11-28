import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// `npm run dev:web` proxies the API to a running bot (BOT_URL, default the bot's config port 8788)
const bot = process.env.BOT_URL ?? "http://127.0.0.1:8788";

export default defineConfig({
  root: __dirname,
  plugins: [react(), tailwindcss()],
  build: { outDir: "dist", emptyOutDir: true },
  server: {
    proxy: {
      "/api": {
        target: bot,
        changeOrigin: true,
        // the bot refuses cross-site Origins; present the request as the bot's own page
        configure: (proxy) => proxy.on("proxyReq", (req) => req.setHeader("origin", bot)),
      },
    },
  },
});
