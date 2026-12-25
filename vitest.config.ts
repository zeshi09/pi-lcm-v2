import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@earendil-works/pi-coding-agent": resolve(__dirname, "test/helpers/pi-host-shim.ts"),
      "@earendil-works/pi-ai": resolve(__dirname, "test/helpers/pi-host-shim.ts"),
      "@earendil-works/pi-agent-core": resolve(__dirname, "test/helpers/pi-host-shim.ts"),
      "@earendil-works/pi-tui": resolve(__dirname, "test/helpers/pi-host-shim.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["**/*.test.ts"],
  },
});
