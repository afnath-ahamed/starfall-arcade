import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Builds the game client into dist/ — the static-assets directory
// wrangler.toml points at. The Worker itself (src/worker.ts) is
// bundled by Wrangler at deploy time.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
