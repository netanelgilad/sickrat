import { passwordConstraints, type PasswordConstraints } from "@sickrat/protocol";

// Agent-facing option values: KEY={JSON policy}; never contains passwords.
export function generationPolicies(assignments: string[], constraints: string[]) {
  const generated = new Map<string, string>();
  for (const assignment of assignments) {
    const match = assignment.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.+)$/);
    if (!match || generated.has(match[1]) || match[2].startsWith("sickrat://")) throw new Error("Use --generate-env KEY=new/secret-ref, once per key, with a plain new ref.");
    generated.set(match[1], match[2]);
  }
  const policies = new Map<string, PasswordConstraints>();
  for (const constraint of constraints) {
    const equal = constraint.indexOf("=");
    const key = constraint.slice(0, equal);
    if (equal < 1 || !generated.has(key) || policies.has(key)) throw new Error("Each --password-constraints KEY={JSON} must match one --generate-env.");
    policies.set(key, passwordConstraints(JSON.parse(constraint.slice(equal + 1))));
  }
  return [...generated].map(([env, ref]) => ({ type: "secret" as const, ref, env, generate: policies.get(env) ?? passwordConstraints({}) }));
}
