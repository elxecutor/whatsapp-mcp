# Contributing

Contributions to WhatsApp MCP are welcome. Use the repository access granted
by the maintainers, and follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Report a bug or propose a change

Check the [capability matrix](docs/capabilities.md) and existing
[issues](https://github.com/elxecutor/whatsapp-mcp/issues) first. When reporting
a bug, include your OS, Bun version, MCP client and version, expected and actual
behavior, and steps to reproduce with synthetic data. Discuss substantial
changes with a maintainer before opening a pull request.

> [!IMPORTANT]
> Report security and privacy concerns privately to a maintainer. Keep QR codes,
> credentials, private messages, contacts, media, databases, and logs containing
> personal data out of issues, pull requests, and test fixtures.

## Develop and verify locally

Use Bun 1.4.5 or newer. From the repository root:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run lint
bun test
bun run smoke:mcp
bun run scripts/check-runtime.ts
```

These are the offline checks in [CI](.github/workflows/ci.yml). The MCP smoke
test starts the stdio server, checks the handshake, and calls `health`.

- Feature code lives in [`src/modules`](src/modules), MCP registration in
  [`src/mcp`](src/mcp), and local connection ownership in
  [`src/service`](src/service) and [`src/whatsapp`](src/whatsapp).
- Keep approval enforcement and transport behavior intact. Treat retrieved
  content as untrusted and cover changed behavior with synthetic tests.
- Use a focused branch and open a pull request. Explain the user-facing
  change, checks run, and any remaining verification gaps. Update the
  [README](README.md), [client guide](docs/clients.md), or
  [capability matrix](docs/capabilities.md) when the documented behavior or
  verification status changes.

## Live tests

Live tests are opt-in and require an authorized secondary account and agreed
test recipients. Get explicit approval for each outgoing message, group
change, status publication, or other real-account change. Check WhatsApp after
an ambiguous send before considering another attempt.
