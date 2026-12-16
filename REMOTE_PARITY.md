# OPENDOM remote interface — parity implementation notes

## Source of truth

The ESP32 local application in the firmware project is the reference interface. Its pages and data model are defined by `data/index.html`, `data/style.css`, and `data/app.js`. The remote web application must preserve the same user-facing sections: dashboard, sensors, actuators/devices, automation rules, settings/system status, and profile/session.

## Current remote transport

The current remote page connects directly to the MQTT broker over WSS and subscribes to:

- `<base>/status`
- `<base>/sensors`
- `<base>/actuators`

It publishes actuator commands to `<base>/cmd` using the existing payload:

```json
{"id":"relay_1","action":"turn_on"}
```

The ESP32 currently handles only those actuator commands. It publishes telemetry and retained status, but it does not provide remote configuration, rule management, profile management, or system administration RPC. Those features cannot work by adding browser controls alone.

## Security requirements for full parity

- Never put ESP32 Wi-Fi, MQTT broker, root, or local-login credentials in this repository or browser JavaScript.
- The browser must use a dedicated, least-privilege MQTT account over WSS/TLS.
- Administrative writes must require an explicit authorization check on the ESP32; broker login alone must not silently grant configuration access.
- Remote configuration reads must redact Wi-Fi passwords, MQTT passwords, CA/private credentials, and local account secrets.
- Remote writes must update only permitted configuration fields, validate the complete document, preserve secrets, and persist atomically with rollback on failure.
- RPC requests need unique IDs, bounded payload sizes, timeouts, and correlated replies. Unknown operations and malformed requests must be rejected.

## Required parity work

1. Port the local interface structure and styles to the remote page without changing the local firmware UI.
2. Keep telemetry and actuator commands compatible with the existing MQTT topics and payloads.
3. Add a versioned request/reply MQTT protocol for safe configuration and rule operations.
4. Extend the ESP32 MQTT callback to implement that protocol using the same validation and authorization rules as the local HTTP API.
5. Test browser rendering, reconnect behavior, stale telemetry, rejected commands, configuration rollback, and firmware compilation before enabling administrative controls.

## Current limitation

Until the ESP32 request/reply handler is implemented and deployed, the remote page can truthfully provide live telemetry and actuator commands only. Configuration, rules, and profile controls must not be presented as operational.
