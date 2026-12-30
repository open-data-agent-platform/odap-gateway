import { defineConfig } from "vitest/config";

export default defineConfig({ test: {
  include: ["tests/cards-dbt/*.integration.ts"], maxWorkers: 1, environment: "node",
  testTimeout: 30000,
} });
