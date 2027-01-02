# Capability scope configuration

Set `HEXU_CAPABILITY_SCOPE_CONFIG` to a JSON file path before starting `hexu-server daemon run` (or `serve`). When unset, startup uses the default unrestricted capability behavior.

```json
{
  "defaultAllow": true,
  "capabilities": {
    "files.write": false
  }
}
```

## Schema rules (`src/capability_scope.rs`)

- The root JSON value must be an object with **exact two keys**: `defaultAllow` (boolean) and `capabilities` (object mapping capability name to boolean). Extra or missing keys fail startup.
- Capability names are non-empty, case-sensitive, exact-match strings containing only ASCII letters, digits, dots (`.`), underscores (`_`), and hyphens (`-`).
- An explicit entry in `capabilities` overrides `defaultAllow` for that exact capability name (for example, `files.write` does not match `files.write.preview`).

## Fail-closed startup validation

`hexu-server` loads and validates `HEXU_CAPABILITY_SCOPE_CONFIG` before binding the gateway listener:

- A missing, unreadable, or invalid JSON file stops startup with exit code `1`.
- Because the v1.0 transparent forwarding gateway does not inspect or enforce per-request capabilities, any policy that would deny at least one capability (`defaultAllow: false` or any capability mapped to `false`, including the example above) fails closed at startup with `restrictive capability scopes require a capability-aware gateway`.
- Only an explicitly permissive config (`"defaultAllow": true` with no `false` overrides) passes startup validation in v1.0.
