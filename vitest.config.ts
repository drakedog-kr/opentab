import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["agents/src/**/*.test.ts", "scripts/**/*.test.ts"],
    fileParallelism: false,
  },
});
