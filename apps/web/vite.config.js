import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

const worker = "http://127.0.0.1:8787";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    fs: {
      // Keep local D1 and private exports outside the dev server.
      allow: [
        ".",
        fileURLToPath(new URL("../../packages/train/", import.meta.url)),
      ],
    },
    proxy: {
      "/api/": {
        target: worker,
        changeOrigin: true,
        // Wrangler uses its own port. Only translate same-origin local requests.
        bypass(req) {
          const { host, origin } = req.headers;
          if (host === "127.0.0.1:5173" && origin === "http://" + host) {
            req.headers.origin = worker;
          }
        },
      },
    },
  },
});
