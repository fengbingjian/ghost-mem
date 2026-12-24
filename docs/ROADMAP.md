# Roadmap

The [changelog](../CHANGELOG.md) lists the features planned for the initial release.

## Client integration and performance

- Verify Claude Code and Gemini CLI against live clients and investigate Gemini JSONL handling.
- Track client format changes with fixtures and improve handling of commented settings.
- Evaluate experimental Codex hooks and measure replay costs for large transcripts.

## Future proposals

- Offer remote LLM extraction with explicit user consent and configurable providers.
- Add daemon service installers for macOS `launchd` and Linux `systemd`.
- Support Windows and additional transcript formats.
- Add file upload and ingestion to the dashboard and expand review workflows.
- Provide independent retention policies for session data and support local IPC.

Future features must preserve human review, revocation, machine isolation and project isolation.
