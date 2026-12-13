import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import Ajv2020 from "ajv/dist/2020";
import schema from "../schemas/gateway-control-0.1.schema.json";
import { isApprovalContract, isEvidenceReceipt, isSemanticRelease, evaluateUntrustedExecution } from "../lib/control-objects";

const header = { schemaVersion: "0.1", id: "id", tenantId: "tenant" };
const release = { ...header, definitionDigest: "digest", sourceRevision: "s1", owner: "owner", state: "released" };
const contract = { ...header, semanticReleaseId: "id", principalId: "u", agentId: "a", actionDigest: "q",
  policyRevision: "p", sourceRevision: "s1", target: "demo.orders", reservationId: "r",
  expiresAt: "2026-11-06T00:00:00.000Z", actionType: "data.read", state: "authorized",
  authority: { mode: "policy", reference: "rule1" } };
const context = { tenantId: "tenant", principalId: "u", agentId: "a", actionDigest: "q",
  policyRevision: "p", sourceRevision: "s1", target: "demo.orders", reservationId: "r",
  now: Date.parse("2026-11-05T00:00:00Z"), permissionGranted: true, reservationActive: true };

describe("Gateway 0.1 tooling schema and runtime parity", () => {
  const validate = new Ajv2020({ strict: true }).compile(schema);
  const receipt = { ...header, intentId: "i", reason: "recorded", recordedAt: contract.expiresAt,
    outcome: "pending", contractId: contract.id, semanticReleaseId: release.id };
  function check(value: unknown) {
    const expected = isSemanticRelease(value) || isApprovalContract(value) || isEvidenceReceipt(value);
    expect(validate(value), JSON.stringify(value)).toBe(expected);
  }
  it("matches runtime trimming in Python and JavaScript across Unicode", () => {
    // Python JSON Schema uses Python regex semantics, not ECMAScript whitespace.
    const python = process.env.ODAP_TEST_PYTHON || (process.platform === "win32" ? "python" : "python3");
    const rejected = execFileSync(python, ["-B", "-c", `
import json, re, sys
pattern = re.compile(json.load(sys.stdin.buffer)["$defs"]["text"]["pattern"])
print(json.dumps([n for n in range(0x110000) if not pattern.search(chr(n))]))
`], { input: JSON.stringify(schema), encoding: "utf8", timeout: 10000 });
    const expected: number[] = [];
    const pattern = new RegExp(schema.$defs.text.pattern, "u");
    const jsRejected: number[] = [];
    for (let n = 0; n <= 0x10ffff; n++) {
      const value = String.fromCodePoint(n);
      if (!value.trim()) expected.push(n);
      if (!pattern.test(value)) jsRejected.push(n);
    }
    expect(JSON.parse(rejected)).toEqual(expected);
    expect(jsRejected).toEqual(expected);
    for (const item of [release, contract, receipt]) {
      for (const id of ["\u0085", "\u001c", "\ufeff\u3000", "\ufeffx\u3000"]) check({ ...item, id });
    }
  }, 15000);
  it("agrees on required fields, versions, unexpected data and invalid values", () => {
    for (const item of [release, contract, receipt]) {
      expect(validate(item)).toBe(true);
      check({ ...item, unknown: true });
      check({ ...item, schemaVersion: "0.2" });
      for (const key of Object.keys(item)) {
        check(Object.fromEntries(Object.entries(item).filter(([name]) => name !== key)));
        for (const value of [null, false, 0, [], {}, "", " \t", "\uFEFF", " x "]) check({ ...item, [key]: value });
      }
    }
    for (const authority of [{}, { ...contract.authority, extra: 1 }, { mode: "policy", reference: " " },
      { mode: "unknown", reference: "r" }]) check({ ...contract, authority });
  });
  it("distinguishes shape from eligibility across all release, contract and authority states", () => {
    for (const state of ["released", "deprecated", "revoked"]) {
      for (const status of ["authorized", "consumed", "revoked"]) {
        for (const mode of ["human", "policy"]) {
          const r = { ...release, state }, c = { ...contract, state: status, authority: { mode, reference: "r" } };
          expect(validate(r) && validate(c)).toBe(true);
          expect(evaluateUntrustedExecution(r, c, context).allowed).toBe(state === "released" && status === "authorized");
        }
      }
    }
  });
  it("checks receipt references independently for every outcome", () => {
    for (const outcome of ["denied", "pending", "succeeded", "failed", "cancelled", "unknown"]) {
      for (const contractId of [null, "c", " "]) for (const semanticReleaseId of [null, "r", " "]) {
        check({ ...receipt, outcome, contractId, semanticReleaseId });
      }
    }
  });
  it("checks UTC calendar boundaries without relying on optional format validation", () => {
    for (const year of ["0000", "1900", "2000", "2024", "2025", "2100", "2400", "9999"]) {
      for (let month = 0; month <= 13; month++) for (const day of ["00", "01", "28", "29", "30", "31", "32"]) {
        const at = `${year}-${String(month).padStart(2, "0")}-${day}T23:59:59.999Z`;
        check({ ...contract, expiresAt: at });
        check({ ...receipt, recordedAt: at });
      }
    }
    for (const time of ["24:00:00.000Z", "00:60:00.000Z", "00:00:60.000Z", "00:00:00Z", "00:00:00.000Z\n"]) {
      check({ ...receipt, recordedAt: "2000-01-01T" + time });
    }
  });
});

describe("untrusted control object boundary", () => {
  it("accepts valid JSON objects and rejects unknown fields and versions", () => {
    expect(evaluateUntrustedExecution(release, contract, context).allowed).toBe(true);
    expect(isSemanticRelease({ ...release, tenant: "other" })).toBe(false);
    expect(isSemanticRelease({ ...release, schemaVersion: "0.2" })).toBe(false);
    expect(isApprovalContract({ ...contract, authority: { ...contract.authority, bypass: true } })).toBe(false);
  });
  it("rejects every omitted contract field", () => {
    for (const field of Object.keys(contract)) {
      const partial: Record<string, unknown> = { ...contract };
      delete partial[field];
      expect(isApprovalContract(partial)).toBe(false);
    }
  });
  it("rejects malformed JSON values without throwing", () => {
    for (const bad of [null, [], 1, true, "x", {}, { id: 4 }]) {
      expect(evaluateUntrustedExecution(bad, bad, bad)).toEqual({ allowed: false, reason: "invalid_wire_object" });
    }
    expect(evaluateUntrustedExecution(release, contract, { ...context, permissionGranted: "true" }).allowed).toBe(false);
  });
  it("requires canonical UTC timestamps and rejects impossible dates", () => {
    for (const expiresAt of ["2026-02-30T00:00:00.000Z", "tomorrow", "2026-11-06", "2026-11-06T00:00:00+00:00"]) {
      expect(isApprovalContract({ ...contract, expiresAt })).toBe(false);
    }
  });
  it("requires explicit missing references only for denied receipts", () => {
    const receipt = { ...header, intentId: "intent", reason: "not authorized", recordedAt: "2026-11-05T00:00:00.000Z",
      outcome: "denied", contractId: null, semanticReleaseId: null };
    expect(isEvidenceReceipt(receipt)).toBe(true);
    expect(isEvidenceReceipt({ ...receipt, outcome: "succeeded" })).toBe(false);
    expect(isEvidenceReceipt({ ...receipt, contractId: undefined })).toBe(false);
  });
});
