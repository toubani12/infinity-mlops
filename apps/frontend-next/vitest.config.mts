import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  resolve: { tsconfigPaths: true },
  test: {
    environment: "jsdom",
    setupFiles: ["./vitest.setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
    coverage: {
      include: ["src/lib/**", "src/components/**", "src/hooks/**"],
      reporter: ["text-summary", "text"],
      thresholds: { lines: 70, statements: 70, functions: 70, branches: 70 },
    },
  },
});
