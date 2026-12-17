import { FlatCompat } from "@eslint/eslintrc";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const compat = new FlatCompat({
  baseDirectory: __dirname
});

const eslintConfig = [
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  {
    ignores: [
      ".next/**",
      ".tmp/**",
      "node_modules/**",
      "coverage/**",
      "out/**",
      "dist/evidence/**",
      "dist/evidence-verifier/**",
      "dist/adapters/**",
      "dist/postgresql/**",
      "dist/nvidia-import/**",
      "dist/semantic-metadata-import/**",
      "next-env.d.ts"
    ]
  }
];

export default eslintConfig;
