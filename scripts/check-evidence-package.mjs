// Run a reviewed copy from outside the artifact. Never load code from the package.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";

const tools = ["odap-evidence.cjs", "verify-postgresql-denial.py", "verify-auxiliary-cost-evidence.py"];
const files = ["LICENSE", ...tools.flatMap(file => [file, file + ".sha256"])];
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const digest = /^[a-f0-9]{64}$/;
function requireMatch(ok) {
  if (!ok) throw new Error("Package mismatch");
}

async function read(directory, file, limit) {
  const path = join(directory, file);
  const before = await lstat(path);
  requireMatch(before.isFile() && before.nlink === 1 && before.size > 0 && before.size <= limit);
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    requireMatch(stat.isFile() && stat.nlink === 1 && stat.dev === before.dev &&
      stat.ino === before.ino && stat.size === before.size);
    const bytes = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await handle.read(bytes, used, bytes.length - used, null);
      if (!bytesRead) break;
      used += bytesRead;
    }
    requireMatch(used === stat.size);
    return bytes.subarray(0, used);
  } finally { await handle.close(); }
}

async function check(directory, expected) {
  requireMatch((await lstat(directory)).isDirectory());
  const names = await readdir(directory);
  requireMatch(names.length === files.length + 1 && names.includes("build.json") && files.every(f => names.includes(f)));
  const bytes = await read(directory, "build.json", 16384);
  requireMatch(sha256(bytes) === expected);
  const { builder } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const { node, esbuild, lockSha256 } = builder;
  requireMatch(typeof node === "string" && /^v\d+\.\d+\.\d+$/.test(node) &&
    typeof esbuild === "string" && /^\d+\.\d+\.\d+$/.test(esbuild) &&
    typeof lockSha256 === "string" && digest.test(lockSha256));

  // Read only fixed names and reconstruct the manifest, including exact sidecar bytes.
  const entries = [];
  for (const file of files) {
    const data = await read(directory, file, 1024 * 1024);
    if (file.endsWith(".sha256")) {
      const tool = entries.at(-1);
      requireMatch(data.equals(Buffer.from(tool.sha256 + "  " + tool.file + "\n")));
    }
    entries.push({ file, bytes: data.length, sha256: sha256(data) });
  }
  const manifest = { format: "odap-evidence-package-v1", license: "Apache-2.0",
    builder: { node, esbuild, lockSha256 }, files: entries };
  requireMatch(bytes.equals(Buffer.from(JSON.stringify(manifest, null, 2) + "\n")));
  return { matched: true, manifestSha256: expected, filesChecked: entries.length, builder, issuerAuthenticated: false };
}

const [directory, expected] = process.argv.slice(2);
if (process.argv.length !== 4 || !directory || !digest.test(expected)) {
  console.error("Usage: node check-evidence-package.mjs <directory> <trusted-build-sha256>");
  process.exitCode = 2;
} else {
  try {
    console.log(JSON.stringify(await check(directory, expected)));
  } catch {
    console.error("Unreadable or mismatched evidence package");
    process.exitCode = 1;
  }
}
