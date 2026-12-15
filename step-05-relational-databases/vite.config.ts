import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  plugins: [cloudflare()],
  ssr: true,
  build: {
    rollupOptions: {
      input: "src/index.ts",
    },
  },
});
