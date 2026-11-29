import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // shown in the UI footer, so you can tell whether a redeploy really rebuilt the image
  define: { __BUILD_TIME__: JSON.stringify(new Date().toISOString()) },
  server: {
    // `npm run dev` proxies the API to a locally running backend
    proxy: { "/api": { target: "http://127.0.0.1:8088", changeOrigin: false } },
  },
  build: { outDir: "dist", sourcemap: false, chunkSizeWarningLimit: 800 },
});
