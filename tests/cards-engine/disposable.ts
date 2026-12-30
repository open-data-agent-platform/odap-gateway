import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { Client } from "pg";
import type { PostgresHostConfig } from "../../integrations/postgresql";

const bin = resolve(".tmp/parallel-pg/node_modules/@embedded-postgres/windows-x64/native/bin");
const host = "127.0.0.1";

async function freePort() {
  const server = createServer();
  await new Promise<void>((ok, fail) => server.once("error", fail).listen(0, host, ok));
  const address = server.address();
  await new Promise<void>((ok, fail) => server.close(error => error ? fail(error) : ok()));
  if (!address || typeof address === "string") throw new Error("No local test port");
  return address.port;
}

// Never accepts an endpoint, an existing cluster or an operator's connection string.
export async function withCardCluster(run: (admin: Client, config: PostgresHostConfig,
  counts: () => Promise<number>, directory: string) => Promise<void>) {
  const env = { NODE_ENV: "test" as const, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec,
    PATH: bin + ";" + process.env.SystemRoot + "\\System32", LC_ALL: "C" };
  const options = { windowsHide: true, env, encoding: "utf8" as const, timeout: 60000 };
  const version = execFileSync(join(bin, "postgres.exe"), ["--version"], options).trim();
  if (version !== "postgres (PostgreSQL) 17.12" || process.versions.node !== "24.22.1") throw new Error("Unexpected test runtime");
  const port = await freePort();
  await mkdir(".tmp", { recursive: true });
  const directory = await mkdtemp(resolve(".tmp/cards-pg-"));
  const data = join(directory, "data"), log = join(directory, "engine.log");
  const ctl = (...args: string[]) => execFileSync(join(bin, "pg_ctl.exe"), ["-D", data, "-w", "-t", "45", ...args],
    { ...options, stdio: "ignore" });
  const password = randomBytes(32).toString("hex");
  const database = "odap_pg_fixture";
  const connect = async (name: string) => {
    const db = new Client({ host, port, user: "postgres", password, database: name, ssl: false, connectionTimeoutMillis: 5000 });
    await db.connect();
    try {
      const { rows: [info] } = await db.query("SELECT current_setting('data_directory') AS dir, current_setting('server_version_num') AS version");
      if (info.version !== "170012" || await realpath(info.dir) !== await realpath(data)) throw new Error("Wrong test cluster");
      return db;
    } catch (error) { await db.end(); throw error; }
  };
  try {
    const initial = join(directory, "bootstrap.tmp");
    await writeFile(initial, password + "\n", { mode: 0o600, flag: "wx" });
    try {
      execFileSync(join(bin, "initdb.exe"), ["-D", data, "-U", "postgres", "-A", "scram-sha-256", "--pwfile", initial,
        "--locale=C", "--encoding=UTF8", "--no-sync"], { ...options, stdio: ["ignore", "pipe", "inherit"] });
    } finally { await unlink(initial); }
    ctl("start", "-l", log, "-o", "-h 127.0.0.1 -p " + port +
      " -c logging_collector=on -c log_parameter_max_length=0 -c log_min_error_statement=panic -c log_line_prefix=%u:");
    const bootstrap = await connect("postgres");
    try { await bootstrap.query("CREATE DATABASE odap_pg_fixture"); } finally { await bootstrap.end(); }
    const admin = await connect(database);
    try {
      const config: PostgresHostConfig = { host, port, user: "cards_reader", database,
        password: randomBytes(32).toString("hex"), tls: { insecureLoopback: true },
        statementTimeoutMs: 5000, lockTimeoutMs: 1000, deadlineMs: 12000 };
      await admin.query("CREATE ROLE cards_reader LOGIN PASSWORD '" + config.password + "'");
      await admin.query("ALTER ROLE cards_reader SET log_statement = 'all'");
      const counts = async () => (await admin.query(`SELECT count(*)::int AS n
        FROM regexp_split_to_table(pg_read_file(pg_current_logfile()), chr(10)) line
        WHERE starts_with(line, 'cards_reader:') AND strpos(line, 'SELECT pg_catalog.count(*) AS metric_value FROM ONLY') > 0`)).rows[0].n;
      await run(admin, config, counts, directory);
    } finally { await admin.end(); }
  } finally {
    if (existsSync(join(data, "postmaster.pid"))) ctl("stop", "-m", "fast");
    if (existsSync(join(data, "postmaster.pid"))) throw new Error("Test cluster shutdown unconfirmed");
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}
