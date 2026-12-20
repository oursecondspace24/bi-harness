import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";
import path from "node:path";

export default defineConfig({
  plugins: [react(), viteSingleFile()],
  build: {
    outDir: "dist/professional",
    emptyOutDir: true,
    target: "esnext",
    assetsInlineLimit: 100000000,
    rollupOptions: {
      input: {
        professional: path.resolve(__dirname, "professional.html"),
      },
    },
  },
});
