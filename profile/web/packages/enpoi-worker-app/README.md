# dsh-enpoi-worker-app

Worker overlay bundle for `dsh --profile worker`. Applied after
`@deepseek-ai/dsh-base` and `@deepseek-ai/dsh-web-app`, it disables Web UI,
browser roster, Web listener, operator/config RPC and UI-only rows by id, and
inserts `worker-startup`, `dsh-enpoi-peer-identity` and
`dsh-enpoi-peer-carrier`.

Launch flags: `--peer-port`, `--peer-max-followers`,
`--peer-follow-budget-ms`. The composition is frozen at process start (no HMR).
