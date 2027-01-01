# Capability scope configuration

Set `HEXU_CAPABILITY_SCOPE_CONFIG` to a JSON file path before starting the service. Without this variable, startup uses the existing capability behavior.

```json
{
  "defaultAllow": true,
  "capabilities": {
    "files.write": false
  }
}
```

Both fields are required. Capability names are case-sensitive and match exactly. Use letters, digits, dots, underscores, and hyphens. Each capability decision is a boolean and overrides `defaultAllow`.

The service validates explicitly configured files before starting the gateway. A missing or invalid file stops startup. The current gateway cannot enforce request-level scopes. Any policy that would deny a capability also stops startup, including the example above.
