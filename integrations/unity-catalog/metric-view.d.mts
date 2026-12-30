export function qualified(value: unknown): value is string;
export function selectMeasure(raw: string, measure: string): {
  version: "1.1"; source: string; filter?: string;
  measures: { name: string; expr: string }[];
  fields?: { name: string; expr: string }[];
  dimensions?: { name: string; expr: string }[];
};
