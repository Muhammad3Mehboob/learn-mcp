import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";

// This Worker has no browser client, so the plugin builds only the Worker.
// The entrypoint comes from cloudflare.config.ts; do not add a client entry
// here, or Vite would bundle the Worker code for the browser as well.
export default defineConfig({
  plugins: [cloudflare()],
});
