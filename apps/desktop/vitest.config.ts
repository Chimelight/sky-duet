import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    include: ["src/**/__tests__/**/*.test.{ts,tsx}"],
    exclude: ["e2e/**", "node_modules/**", "dist/**"],
    restoreMocks: true,
    clearMocks: true,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      include: [
        "src/lib/auditionEngine.ts",
        "src/lib/playbackSnapshot.ts",
        "src/components/ReleaseNotesView.tsx",
        "src/lib/bridge.ts",
        "src/lib/instrumentResolve.ts",
        "src/lib/i18n.tsx",
        "src/components/InstrumentIcon.tsx",
      ],
      thresholds: {
        lines: 75,
        statements: 75,
        functions: 75,
        branches: 75,
      },
    },
  },
});
