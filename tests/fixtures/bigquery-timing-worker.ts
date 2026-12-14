import { once } from "node:events";
import { parentPort, workerData } from "node:worker_threads";
import { openPostgresSqliteControl } from "../../integrations/postgresql/sqlite-control";
import { timingReader } from "./bigquery-timing";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const { path, barrier, rounds } = workerData as { path: string; barrier: SharedArrayBuffer; rounds: number };
let networkAttempted = false;
globalThis.fetch = async () => { networkAttempted = true; throw new Error("Unexpected network call"); };

async function run() {
  if (!parentPort) throw new Error("Timing worker requires a parent");
  const gate = new Int32Array(barrier);
  const store = openPostgresSqliteControl(path);
  try {
    const reader = new DatabaseSync(path, { readOnly: true });
    try {
      const measure = timingReader(store.db, reader);
      for (let round = 0; round < rounds; round++) {
        const [job] = await once(parentPort, "message");
        parentPort.postMessage("ready");
        // Start the clock only after every lane has an admitted intent.
        if (Atomics.wait(gate, 0, round, 15000) === "timed-out") throw new Error("Timing barrier expired");
        const sample = await measure(job);
        if (networkAttempted) throw new Error("Unexpected network call");
        parentPort.postMessage(sample);
      }
    } finally { reader.close(); }
  } finally { store.close(); }
}

void run();
