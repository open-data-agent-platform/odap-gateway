import { defineConfig } from "vitest/config";

export default defineConfig({ test: {
  include: ["tests/cards-engine/*.integration.ts"], maxWorkers: 1, environment: "node",
  testTimeout: 120000, hookTimeout: 90000,
} });
