# Contributing

Contributions to OrbisCast are welcome. Before opening a pull request, review the project documentation and run the relevant checks locally.

## Reporting issues

Use [GitHub Issues](https://github.com/zbejas/orbiscast/issues) to report reproducible bugs or propose improvements. Include the application version, deployment method, relevant logs with credentials removed, and steps to reproduce the issue.

## Pull requests

1. Create a focused branch from the current default branch.
2. Keep each change scoped and use a descriptive commit message.
3. Add or update tests when behavior changes.
4. Update the documentation when user-visible behavior, configuration, or deployment requirements change.
5. Run typechecking, unit/API tests, and the production build before submitting.
6. Describe the change, its rationale, and the validation performed.

## Engineering standards

- Follow the existing TypeScript and React conventions.
- Preserve compatibility with existing SQLite data and include migrations when schema changes require them.
- Do not commit secrets, provider credentials, private playlist URLs, build output, or application data.
- Keep sensitive values out of logs and error responses.
- Preserve the documented runtime constraints and playback safety defaults.

See [DEVELOPMENT.md](DEVELOPMENT.md) for the project layout, local workflow, and engineering constraints.
