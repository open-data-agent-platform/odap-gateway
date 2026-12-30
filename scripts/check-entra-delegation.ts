import { profile, reviewEntraDelegation } from "../integrations/entra/review";
import { postgresEvidenceMaxBytes } from "../lib/postgresql-evidence";
import { readEvidenceText } from "./evidence-input";

async function read(file: string, pin: string, limit = 8192) {
  const digest = (await readEvidenceText(pin, 128, true)).replace(/\r?\n$/, "");
  return { json: await readEvidenceText(file, limit, true), digest };
}

async function main(args: string[]) {
  if (args.length !== 10) throw new Error();
  const hop = (i: number) => args[i] === "-" && args[i + 1] === "-" ? null : read(args[i], args[i + 1]);
  const result = await reviewEntraDelegation({
    mapping: await read(args[0], args[1]),
    evidence: await read(args[2], args[3], postgresEvidenceMaxBytes),
    middle: await hop(4), exchange: await hop(6), resource: await hop(8),
  });
  console.log(JSON.stringify(result));
  process.exitCode = { consistent: 0, conflict: 1, insufficient: 2, unsupported: 3 }[result.status];
}

main(process.argv.slice(2)).catch(() => {
  console.log(JSON.stringify({ profile, status: "unsupported", reason: "input", authorizationGranted: false }));
  process.exitCode = 3;
});
