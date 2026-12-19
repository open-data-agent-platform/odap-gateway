import { execFileSync } from "node:child_process";
import { compileExercise } from "./bundle.mjs";

if (process.argv.length !== 2) throw new Error("This synthetic exercise takes no arguments");
const { replay } = await compileExercise("exit.ts");
const output = execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=commonjs", "-"], {
  input: replay, encoding: "utf8", timeout: 90000,
  env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMPDIR: process.env.TMPDIR },
});
console.log(JSON.stringify(JSON.parse(output), null, 2));
