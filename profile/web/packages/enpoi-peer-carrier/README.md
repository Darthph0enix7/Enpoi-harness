# dsh-enpoi-peer-carrier

Standalone authenticated, peer-only loopback carrier. Serves the generated
`peer.*` unary methods and `peer/follow` over the remote mux; refuses non-loopback
Host headers, browser `Origin` headers, missing bearers and non-peer paths.

It provides no `peerRouting` service and registers no `llm/stream` listener, so a
full worker keeps its normal chains and catalog routing. Config: `port` (`0` for
an OS-selected port), `maxFollowers`, `followBudgetMs`. The selected port is
published as `peerCarrierPort`.
