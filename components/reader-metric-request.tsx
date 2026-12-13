"use client";

import { Plus, ScanLine, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { checkMetricPreview, readerPreview, type Filter } from "../lib/review-metric-preview";
import { ReviewContractRequest } from "./review-contract-request";

const field = "focus-ring mt-1 block w-full min-w-0 rounded-md border border-white/15 bg-[#10151d] px-3 py-2 font-mono text-sm";
const messages = {
  pending: "Checking compilation...",
  compiled: "Compiled. No query was run.",
  invalid: "Check the IDs, unique parameter names and typed values.",
  signedOut: "Your session has ended.",
  denied: "Tenant access denied.",
  unavailable: "Compilation could not be verified.",
  tooLarge: "The preview exceeds 8 KiB.",
  ineligible: "The release or metric is unavailable for these inputs."
};
const labels = { tenantId: "Request tenant", releaseId: "Release ID", target: "Target", metricId: "Metric ID" };
type Parameter = Filter & { value: string; key: number };

export function ReaderMetricRequest() {
  const [scope, setScope] = useState({ tenantId: "", releaseId: "", target: "", metricId: "" });
  const [rows, setRows] = useState<Parameter[]>([]);
  const next = useRef(0);
  const [status, setStatus] = useState<keyof typeof messages | null>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const model = { ...scope, filters: rows };
  const action = readerPreview(model, rows.map(r => r.value));
  function update(key: number, patch: Partial<Parameter>) {
    setRows(rows.map(r => r.key === key ? { ...r, ...patch } : r));
  }
  async function compile(event: FormEvent) {
    event.preventDefault();
    if (active.current || status === "compiled") return;
    if (!action) return setStatus("invalid");
    const controller = new AbortController();
    active.current = controller;
    setStatus("pending");
    const result = await checkMetricPreview(model, action, controller.signal);
    if (!controller.signal.aborted) setStatus(result);
    active.current = null;
  }
  return <details className="my-5 space-y-4 border-y border-white/10 py-4 text-sm text-slate-200">
    <summary className="focus-ring cursor-pointer font-semibold text-sky-300">New metric request</summary>
    <form aria-label="Reader metric preview" autoComplete="off" onSubmit={compile} onChange={() => setStatus(null)}>
      <fieldset disabled={status === "pending" || status === "compiled"} className="min-w-0 space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          {Object.entries(labels).map(([key, label]) => <label key={key} className="min-w-0">{label}
            <input required className={field} spellCheck={false} value={scope[key as keyof typeof labels]}
              onChange={e => setScope({ ...scope, [key]: e.target.value })} /></label>)}
        </div>
        {rows.map(r => <div key={r.key} className="grid grid-cols-2 items-end gap-3 sm:grid-cols-[1fr_8rem_1fr_auto]">
          <label className="min-w-0">Parameter name<input className={field} required maxLength={128} value={r.name}
            onChange={e => update(r.key, { name: e.target.value })} /></label>
          <label>Type<select className={field} value={r.type}
            onChange={e => update(r.key, { type: e.target.value as Filter["type"], value: "" })}>
            <option>STRING</option><option>INT64</option><option>BOOL</option></select></label>
          <label className="min-w-0">Value{r.type === "BOOL" ?
            <select className={field} required value={r.value} onChange={e => update(r.key, { value: e.target.value })}>
              <option value="">Select</option><option>true</option><option>false</option></select> :
            <input className={field} required={r.type === "INT64"} value={r.value}
              onChange={e => update(r.key, { value: e.target.value })} />}</label>
          <button type="button" className="focus-ring size-10" title="Remove parameter" aria-label="Remove parameter"
            onClick={() => { setRows(rows.filter(x => x.key !== r.key)); setStatus(null); }}><Trash2 size={16} /></button>
        </div>)}
        <div className="flex flex-wrap gap-4">
          <button type="button" className="focus-ring flex items-center gap-2 disabled:opacity-50" disabled={rows.length >= 16}
            onClick={() => { setRows([...rows, { key: next.current++, name: "", type: "STRING", value: "" }]); setStatus(null); }}>
            <Plus size={16} />Add parameter</button>
          <button className="focus-ring flex min-h-10 items-center gap-2 rounded-md border border-sky-300/50 px-4 text-sky-200">
            <ScanLine size={16} />Check compilation</button>
        </div>
      </fieldset>
      <p role="status" className="mt-2">{status && messages[status]}</p>
    </form>
    {status === "compiled" && action && <ReviewContractRequest tenantId={scope.tenantId}
      releaseId={scope.releaseId} action={action} onEdit={() => setStatus(null)} />}
  </details>;
}
