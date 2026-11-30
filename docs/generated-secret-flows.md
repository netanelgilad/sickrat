# Password generation

The owner asks an agent to create an account or rotate a password. The agent requests the existing password, if needed, and a **new** reference for the replacement, together with the service’s password rules. The owner reviews the requester, purpose, new reference and rules in the native iOS app, generates or enters a matching value, and approves. The agent receives the approved password in its child process or one-shot MCP collection. The value is never generated on the server.

## Native app

- Missing-secret approval fields offer Generate password. Ordinary missing refs open the configurable native generator; agent-constrained refs generate immediately using the fixed requested rules, and offer regeneration.
- Adding/editing a secret offers the same configurable generator: length, uppercase, lowercase, numbers, symbols, ambiguous characters, allowed symbols and exclusions.
- A generated candidate remains in memory until explicit approval/save. The app clears entered/generated values on background. Nothing is copied to the clipboard automatically.
- Rules are displayed beside the requested ref. Typed and generated values must both satisfy them. Approval remains disabled until all requested values are ready. The app fetches the request again and revalidates immediately before encryption/grant creation.
- Generation requests require new refs. Existing passwords are never silently overwritten or substituted. Ordinary explicit editing of an existing secret remains a separate owner flow.

After the approved agent attempts the service change, the owner retains the old and new references. Sickrat does not claim a transaction across arbitrary services; the agent switches its configured reference only after the service confirms the new credential works.

## Agent technical interface

```sh
sickrat run \
  --env CURRENT_PASSWORD=service/password \
  --generate-env NEW_PASSWORD=service/password/next \
  --password-constraints 'NEW_PASSWORD={"length":18,"symbols":true,"symbolCharacters":"!$","excludeCharacters":"i"}' \
  --message "Rotate the service password using its required password rules" \
  -- node rotate-password.mjs
```

`--generate-env KEY=new/ref` may repeat. `--password-constraints 'KEY={JSON}'` may occur once per generated binding. It cannot target an ordinary env or OAuth binding. Generated refs/keys must be distinct; mixing generation and ordinary access for the same ref is rejected. Omitting a policy selects defaults. Generated-password requests never reuse or populate the CLI timed-grant cache.

MCP `request_access` accepts the same metadata on a secret resource:

```json
{"resources":[{"type":"secret","ref":"service/password/next","generate":{"length":18,"symbols":false}}],"message":"Create a replacement password for the requested service"}
```

MCP collection remains bounded and single-use, and validates returned values against the requested policy. The CLI validates them before passing them to a child. Neither receives the vault root key or provider refresh tokens.

## Policy v1

The signed `resourceRequests` secret entry contains optional `generate` metadata. Omitted policy fields use the defaults below. Unknown rules, wrong types, nulls, unsupported lengths and impossible combinations are rejected rather than weakened.

| Field | Default | Meaning |
| --- | --- | --- |
| `length` | 22 | Exact integer length, 8–128 ASCII characters |
| `uppercase` | true | Include A–Z and require at least one; false forbids them |
| `lowercase` | true | Include a–z and require at least one; false forbids them |
| `numbers` | true | Include 0–9 and require at least one; false forbids them |
| `symbols` | false | Include/require symbols from `symbolCharacters`; false forbids symbols |
| `ambiguous` | false | false excludes exactly `Il1O0` |
| `symbolCharacters` | `!@#$%^&*()-_=+[]{}:,.?` | 1–32 distinct printable ASCII non-alphanumeric symbols |
| `excludeCharacters` | empty | Up to 94 printable ASCII characters to exclude from all classes |

At least one class must be enabled, and every required class must retain a character after exclusions. Arbitrary regexes, Unicode alphabets and length ranges are not policy v1 features. An agent must express a supported exact length or report the unsupported service requirement, rather than silently relaxing it.

The native generator uses `SecRandomCopyBytes`, rejection sampling to avoid modulo bias, and whole-candidate rejection to ensure every required class appears. It never falls back to UUIDs or weaker randomness. Shared JSON fixtures test matching policy interpretation in TypeScript and Swift, alongside native generation and approval revalidation tests.

## Backend compatibility and security

`GET /api/capabilities` advertises `passwordGeneration.version = 1`. The agent CLI checks this before requesting generation, so an older Worker cannot silently ignore the intent. Rules are signed with the existing canonical approval payload and stored in the existing resource JSON; no database migration is required.

The Worker validates policy metadata, rejects existing/duplicate generated refs, and requires `passwordGenerationVersion: 1` plus all corresponding `createdSecrets` on grant submission. This fences older owner clients that ignore the new fields. The legacy approve-without-grant route rejects generation requests. Secret inserts and the encrypted grant remain in the same D1 batch; existing records are never overwritten.

The Worker cannot validate plaintext it cannot decrypt. The native owner app enforces the policy before encryption; agent-side consumers verify the delivered value again. The Worker’s version marker is a compatibility check, not a cryptographic proof that an owner client enforced the policy.

The native app update is separate from the Worker update. Provisioning and deployment are handled by the agent. A vault still on the old PWA must complete native key migration and save a native recovery backup before deploying the current backend, which retires that console. See [native migration](native-ios-migration.md).
