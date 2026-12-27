// Build each widget as a single self-contained HTML file.
// Run with: node scripts/build-widgets.mjs
// (the package.json "build:widgets" script calls this)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// Resolve from this script's folder so the build works from any working dir.
const stepDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(stepDir, "widgets-dist");

// One Vite build per widget: vite-plugin-singlefile only inlines all chunks
// for single-input builds, which is what makes each output self-contained.
const widgets = [
  "widgets/orders-table.html",
  "widgets/sales-chart.html",
  "widgets/order-form.html",
  "widgets/task-status.html",
];

fs.rmSync(outDir, { recursive: true, force: true });

for (const input of widgets) {
  await build({
    root: stepDir,
    configFile: false,
    plugins: [viteSingleFile()],
    build: {
      outDir,
      // Keep earlier widgets: each build only writes its own HTML.
      emptyOutDir: false,
      rollupOptions: {
        input: path.join(stepDir, input),
      },
    },
  });
}
