import { deliverNextControlEvent } from "../../lib/control-audit-delivery";
import { openAuditSink } from "../../integrations/audit/sqlite-sink";
import { jobDatabase } from "./job-sqlite";

const [source, sink, mode] = process.argv.slice(2);
const archive = openAuditSink(sink, "a", "archive");
void deliverNextControlEvent({db:jobDatabase(() => source),tenantId:"a",principalId:"owner"},"archive",async event => {
  const key = await archive.accept(event);
  if (mode === "crash") process.exit(73); // The sink transaction committed; the source cursor has not.
  return key;
}).finally(archive.close).then(state => process.stdout.write(state));
