// Each original CLI parses argv and owns its JSON, stderr and exit status.
const commands = new Map([
  ["verify-settled-evidence", () => import("./verify-settled-evidence.ts")],
  ["verify-auxiliary-cost-evidence", () => import("./verify-auxiliary-cost-evidence.ts")],
  ["verify-cancellation-evidence", () => import("./verify-cancellation-evidence.ts")],
  ["verify-postgresql-evidence", () => import("./verify-postgresql-evidence.ts")],
  ["verify-postgresql-denial", () => import("./verify-postgresql-denial.ts")],
]);

const [command] = process.argv.splice(2, 1);
const load = commands.get(command);
const usage = [
  "Usage: node odap-evidence.cjs <command> [arguments]",
  "After the command use --help for inputs, or --explain before arguments for a summary on stderr.",
  ...commands.keys(),
].join("\n");

if (load) {
  load().catch(() => {
    console.error("Could not load evidence verifier");
    process.exitCode = 1;
  });
} else if (command === "--help" && process.argv.length === 2) {
  console.log(usage);
} else {
  console.error(usage);
  process.exitCode = 2;
}
