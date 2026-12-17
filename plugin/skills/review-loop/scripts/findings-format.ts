// What makes a findings file acceptable: the shape the schema file gives it,
// a verdict its severities support, and the digest that identifies its bytes.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Verdict } from "./contracts";

/** The schema every reviewer's final answer is held to, resolved inside the installed skill. */
export const FINDINGS_SCHEMA = join(import.meta.dir, "..", "findings-schema.json");

/** The part of JSON Schema the findings schema uses. */
interface Schema {
  type?: string | string[];
  enum?: unknown[];
  required?: string[];
  properties?: Record<string, Schema>;
  additionalProperties?: boolean;
  items?: Schema;
}

interface Finding {
  id: string;
  severity: "blocking" | "should-fix" | "nit";
}

interface Findings {
  verdict: Verdict;
  standards: Finding[];
  spec: Finding[];
}

const schema: Schema = JSON.parse(readFileSync(FINDINGS_SCHEMA, "utf8"));

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (Number.isInteger(value)) return "integer";
  return typeof value;
}

function objectProblem(value: Record<string, unknown>, schema: Schema, at: string): string | undefined {
  const missing = (schema.required ?? []).find((key) => !Object.hasOwn(value, key));
  if (missing) return `${at} has no ${missing}`;
  for (const [key, field] of Object.entries(value)) {
    const fieldSchema = schema.properties?.[key];
    if (fieldSchema) {
      const problem = shapeProblem(field, fieldSchema, `${at}.${key}`);
      if (problem) return problem;
    } else if (schema.additionalProperties === false) return `${at} has an unexpected ${key}`;
  }
}

function shapeProblem(value: unknown, schema: Schema, at: string): string | undefined {
  const actual = typeOf(value);
  const types = schema.type === undefined ? [] : [schema.type].flat();
  if (types.length && !types.some((type) => type === actual || (type === "number" && actual === "integer")))
    return `${at} is ${actual}, not ${types.join(" or ")}`;
  if (schema.enum && !schema.enum.includes(value)) return `${at} is not one of ${schema.enum.join(", ")}`;
  if (actual === "object") return objectProblem(value as Record<string, unknown>, schema, at);
  if (actual === "array" && schema.items) {
    for (const [i, item] of (value as unknown[]).entries()) {
      const problem = shapeProblem(item, schema.items, `${at}[${i}]`);
      if (problem) return problem;
    }
  }
}

/** The findings in `bytes`, or why a reviewer's answer cannot stand as a round's result. */
export function readFindings(bytes: string): { findings: Findings } | { problem: string } {
  let value: unknown;
  try {
    value = JSON.parse(bytes);
  } catch {
    return { problem: "The findings are not JSON." };
  }
  const problem = shapeProblem(value, schema, "findings");
  if (problem) return { problem: `The findings do not match the schema: ${problem}.` };
  const findings = value as Findings;
  const actionable = [...findings.standards, ...findings.spec].filter((finding) => finding.severity !== "nit");
  if (findings.verdict === "clean" && actionable.length)
    return {
      problem: `The findings are marked clean but ${actionable.map((finding) => finding.id).join(", ")} still need remediation.`,
    };
  return { findings };
}

export const digest = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
