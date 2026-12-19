import { canonicalControlJson } from "../../../lib/control-objects";
import { exercise, withLedger } from "./replay";

void withLedger(exercise).then(trace => console.log(canonicalControlJson(trace)));
