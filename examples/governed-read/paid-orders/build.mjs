import assert from "node:assert/strict";
import { resolve } from "node:path";
import { buildKit } from "./bundle.mjs";

assert(process.argv.length === 3 && process.argv[2], "Pass a new output directory");
const kit = await buildKit(resolve(process.argv[2]), "examples/governed-read/paid-orders/review.mjs");
console.log(JSON.stringify(kit));
