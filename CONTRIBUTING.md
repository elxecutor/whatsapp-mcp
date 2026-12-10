# Contributing

Thanks for helping improve WhatsApp MCP. This repository is currently private;
contributions are subject to the access the maintainers grant.

## Before you start

- For substantial changes, discuss the problem and proposed approach with a
  maintainer first.
- Use Bun 1.4.5 or newer. Install dependencies with
  `bun install --frozen-lockfile`.
- Keep changes focused and add tests for changed behavior. Follow `AGENTS.md`
  for project architecture, privacy and safety constraints.

## Verify changes

Run the offline checks before submitting:

```sh
bun run typecheck
bun run lint
bun test
bun run smoke:mcp
```

Describe the change, testing performed and any limitations in your pull request.
Update the README, capability matrix or milestone ledger when behavior or
verification status changes.

## Privacy and live tests

Use synthetic fixtures for ordinary development. Never commit or share
credentials, QR codes, private messages, contacts, media, database files or
logs containing personal data. Treat incoming content as untrusted data.

Live tests are opt-in and require an authorized secondary account and explicit
test recipients. Do not send messages, alter groups, publish statuses or make
other real-account changes without explicit approval for each action. Do not
automatically retry ambiguous sends. Report security or privacy concerns
privately to a maintainer rather than publishing exploit details or personal
data in an issue.

Participation is governed by our [Code of Conduct](CODE_OF_CONDUCT.md).
