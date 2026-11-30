import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { passwordConstraints, passwordMeetsConstraints, canonicalApprovalPayload } from "@sickrat/protocol";
import { generationPolicies } from "../src/password-requests.ts";

test("password policy fixtures agree with native supported rules", () => {
  const fixtures = JSON.parse(readFileSync(new URL("../../../packages/protocol/fixtures/password-constraints.json", import.meta.url), "utf8"));
  for (const item of fixtures) {
    if (!item.valid) { assert.throws(() => passwordConstraints(item.policy), item.name); continue; }
    const policy = passwordConstraints(item.policy);
    for (const sample of item.values ?? []) assert.equal(passwordMeetsConstraints(sample.value, policy), sample.matches, item.name);
  }
});
test("agent flags bind rules to the exact generated env and reject ambiguous policies", () => {
  const [resource] = generationPolicies(["NEW_PASSWORD=service/password/next"], ['NEW_PASSWORD={"length":18,"symbols":true,"symbolCharacters":"!$"}']);
  assert.equal(resource.generate.length, 18); assert.equal(resource.generate.symbolCharacters, "!$");
  assert.throws(() => generationPolicies([], ['NEW_PASSWORD={"length":18}']));
  assert.throws(() => generationPolicies(["NEW_PASSWORD=x/y"], ['NEW_PASSWORD={"length":1}']));
  assert.throws(() => generationPolicies(["NEW_PASSWORD=x/y", "NEW_PASSWORD=a/b"], []));
  assert.throws(() => generationPolicies(["NEW_PASSWORD=sickrat://oauth/x/personal"], []));
  const request = { deviceId:"test",command:"test",secretRefs:[resource.ref],resourceRequests:[resource],ephemeralPublicKey:{},timestamp:"test",nonce:"test" };
  assert.notEqual(canonicalApprovalPayload(request), canonicalApprovalPayload({...request,resourceRequests:[{...resource,generate:{...resource.generate,length:19}}]}));
});
