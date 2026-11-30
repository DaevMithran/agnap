# `@agnap/deepseek`

DeepSeek Harness tool authorization backed by key-bound GNAP grants, with
protected tools performed by the AGNAP executor.

When the agent calls a profiled tool, the plugin requests a GNAP grant for that
call and waits. The owner approves, narrows or denies it in a separate process
with [`agnap-owner`](../owner/README.md); the plugin holds no owner credential
and cannot approve anything itself. The plugin targets DeepSeek Harness
`0.2.1-alpha.1` at commit `5badb15009ae1756c3afe0ae0cef1faafc290ccc`.

Generic GNAP messages, signing, access-type registration, grant lifecycle, and
owner-side narrowing belong to [`@agnap/gnap-core`](../gnap-core/README.md),
[`@agnap/gnap-server`](../gnap-server/README.md), and
[`@agnap/access-types`](../access-types/README.md).

## Run the local PoC with DeepSeek Harness

This walkthrough is verified against DeepSeek Harness `0.2.1-alpha.1` at commit
`5badb15009ae1756c3afe0ae0cef1faafc290ccc`. It uses three terminals: the
grant server, the owner, and the Harness.

### Prerequisites

- Node 22.19 or later (the pinned Harness requires `^22.19.0 || >=24.0.0`;
  AGNAP alone needs 22.13) and pnpm. AGNAP pins pnpm 10.33 and the Harness
  pins 11.7; with Corepack enabled each checkout uses the right one.
- A DeepSeek Harness checkout at the pinned commit, fully installed and built.
  `pnpm dsh web` runs the build output and does not rebuild:

  ```sh
  git clone https://github.com/deepseek-ai/deepseek-harness.git
  cd deepseek-harness
  git checkout 5badb15009ae1756c3afe0ae0cef1faafc290ccc
  pnpm install
  pnpm run build
  ```

  The npm package (`npx @deepseek-ai/dsh`) is not the pinned commit. The
  filtered install in `harness-e2e/run.sh` covers only the test and is not
  enough for `dsh web`; the full install also fetches dependencies from hosts
  outside the npm registry.

- Model credentials for the Harness, configured as described in its Web UI
  guide (`docs/user/guide/index.md` in the Harness repository).
- Free loopback ports 4000 (grant server) and 3080 (Harness Web UI).

### 1. Build AGNAP and create keys

From the AGNAP checkout:

```sh
pnpm install
pnpm build
pnpm demo:deepseek-keys /tmp/agnap-deepseek-demo
pnpm agnap-owner keygen ~/.config/agnap-owner
```

The first command writes the resource-server key and registry the plugin and
server share. The second writes the owner key pair; keep `owner.jwk` away from
the agent's user. Both refuse to overwrite existing files.

### 2. Start the grant server

```sh
pnpm gnap-server serve \
  --port 4000 \
  --issuer http://127.0.0.1:4000/ \
  --rs-registry /tmp/agnap-deepseek-demo/deepseek-rs-registry.json \
  --owner-key ~/.config/agnap-owner/owner.pub.jwk \
  --continue-wait 1
```

The startup line should report `owner=owner-key`. `--continue-wait 1` makes
the plugin pick up the owner's decision within a second. Loopback HTTP and the
in-memory store are suitable only for this local demonstration.

### 3. Start the owner

```sh
pnpm agnap-owner watch --url http://127.0.0.1:4000/
```

Each pending grant appears as a card: the agent's name, each requested
operation with its arguments, and the time left. Answer `a` to approve, `n` to
keep only some operations, `d` to deny or `s` to skip.

### 4. Add the plugin to the Harness composition

Create `/tmp/agnap-deepseek.overlay.yml`. Replace `/absolute/path/to/agnap`
with the AGNAP checkout's absolute path:

```yaml
- insert:
    - id: agnap-deepseek
      name: /absolute/path/to/agnap/packages/deepseek/dist/index.js
      config:
        issuer: http://127.0.0.1:4000/
        resourceServerId: deepseek-harness
        resourceServerPrivateJwkFile: /tmp/agnap-deepseek-demo/deepseek-rs-private.jwk
        tokenTtlSeconds: 600
        ownerWaitSeconds: 300
        denyUnprofiledTools: false
        unloadRevokeTimeoutMs: 3000
        profiles:
          - toolName: bash
            operation: shell.exec
            rejectUnknownArguments: true
            arguments:
              description:
                authority: free
              command:
                authority: identity
              timeoutMs:
                required: false
              workdir:
                required: false
              run_in_background:
                required: false
              sandbox_permissions:
                required: false
              justification:
                required: false
                authority: free
```

This profile binds the grant to the exact shell command while allowing the
human-readable description and justification to vary. Optional execution
controls become exact constraints when supplied. Tools without a profile still
flow to later Harness policies because `denyUnprofiledTools` is false.

### 5. Start DeepSeek Harness

From the pinned DeepSeek Harness checkout:

```sh
pnpm dsh web --patch /tmp/agnap-deepseek.overlay.yml
```

Ask the agent to execute a simple shell command, such as `pwd`. The tool call
waits while the owner terminal shows the grant.

### 6. Verify the behavior

- Approve the first `pwd` grant in the owner terminal: the plugin obtains a
  token on its next poll and the command runs.
- Repeat the same command before expiry: the active grant is introspected and
  the owner is not asked again.
- Request a different command: its exact `command` constraint requires a new
  grant, which appears in the owner terminal.
- Deny a grant: the tool call fails with "the owner denied the grant".
- Dispose the agent: the plugin attempts to revoke every live session grant.
- Stop the Harness: the plugin revokes the grants of every session.

`harness-e2e/` automates these checks against the pinned Harness with a
scripted owner; see its README.

## Run the executor demo

This interactive demo starts in the Harness Web UI, asks for a decision in
`agnap-owner`, and shows the resulting API call. The `comment` tool maps to
`github.comment.create` and is performed by [`agnapd`](../executor/README.md),
which holds the downstream credential. The Harness never sees it. The default
run sends comments to a local canary that stands in for GitHub, with a dummy
credential. A [live GitHub option](#live-github-option) uses the same tool.

The tool's profile binds `repository` and `issue` to their exact values, lets
the comment body vary, and asks for a ceiling of three calls. The executor
counts calls in its grant state record, per root grant and operation, and
refuses a call that would pass the ceiling before anything is sent downstream.

### Prerequisites

The [local PoC prerequisites](#prerequisites), plus:

- AGNAP built (`pnpm install && pnpm build`); the demo and the services it
  starts run from the build output.
- Free loopback ports 4000 (grant server), 4100 (`agnapd`) and 4200 (canary).
- A dedicated, clean Harness checkout at the pinned commit for the scripted
  regression check, because `harness-e2e/run.sh` checks out the pin and copies
  the test into that checkout.

### 1. Set up a fresh run directory

From the AGNAP checkout:

```sh
pnpm demo:executor setup
```

Each run gets a new directory (under the system temp directory unless you pass
`--run-dir`), holding:

- `owner/`, mode 0700: the owner key pair from `agnap-owner keygen`. Only
  `owner.pub.jwk` goes to the grant server; `owner.jwk` is readable only by
  the owner, so access to the rest of the demo configuration does not confer
  approval authority. For account-level separation, run the Harness under a
  separate OS user.
- `grant-server/rs-registry.json`: the `agnapd` entry printed by
  `agnapd keygen`. Only `agnapd` introspects tokens in executor mode.
- `agnapd/`: the executor's key, `agnapd.json` with absolute paths, the new
  SQLite grant state record, and a random dummy credential.
- `harness/agnap-demo.overlay.yml`: the demo tool plugin and
  `@agnap/deepseek` with `executorUrl`, `denyUnprofiledTools: true`,
  `tokenTtlSeconds: 600` and `ownerWaitSeconds: 300`. It has no key path.
  `--tool-last` writes the two plugins in the other order.

The demo lives in [`src/demo/`](src/demo/) and runs from its build output in
`dist/demo/`; it is not exported from the package entry point. The demo tool
plugin, [`comment-tool.ts`](src/demo/comment-tool.ts), registers `comment` with
the schema from the
[executor integration test](harness-e2e/agnap-integration.spec.ts), and the
overlay loads it as `dist/demo/comment-tool.js`. Its own body never runs in
this setup; if it does, it fails with `AGNAP_DEMO_COMMENT_BODY_RAN`.

#### Keys

`setup` creates keys only for the owner and the executor. Agent keys are never
generated by hand or written to disk:

| Key                     | Held by                      | Created                                                | Used for                                                                           |
| ----------------------- | ---------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `owner/owner.jwk`       | the owner                    | by `setup`, with `agnap-owner keygen`                  | signing approve and deny decisions; the grant server trusts only `owner.pub.jwk`   |
| `agnapd/agnapd-rs.jwk`  | `agnapd`                     | by `setup`, with `agnapd keygen`                       | identifying the executor when it introspects tokens at the grant server            |
| a session key per agent | `@agnap/deepseek`, in memory | automatically, on the agent's first profiled tool call | signing that agent's grant requests and executor calls; its tokens are bound to it |

Each Harness agent, keyed by its `id`, gets its own Ed25519 key pair, and so
does every subagent. The owner card names a subagent with its parent. A token
issued to one agent cannot be used with another agent's key. The agent holds
neither the owner key nor the executor key, so it cannot approve its own
grants or stand in for the executor. Disposing an agent revokes its grants, but
its key stays in the plugin's memory until the Harness stops.

### 2. Start the services

```sh
pnpm demo:executor start <run-dir>
```

This starts the grant server, `agnapd` and the canary as separate loopback
processes, logging to `<run-dir>/logs/`. Only `agnapd` receives the dummy
credential, in its environment. The command prints the two commands for the
other terminals.

Terminal 2, the owner:

```sh
node packages/owner/dist/cli.js watch --url http://127.0.0.1:4000/ --key <run-dir>/owner/owner.jwk
```

Terminal 3, the pinned Harness checkout with its existing model configuration:

```sh
pnpm dsh web --patch <run-dir>/harness/agnap-demo.overlay.yml
```

Watch the canary with `tail -f <run-dir>/logs/canary.log`, or run
`pnpm demo:executor status <run-dir>` for its request count. The canary logs
every request with its `auth` header, so an allowed call shows the dummy
credential arriving downstream without the Harness ever holding it.

### 3. Run the four steps

Open a fresh Harness session. Send one prompt per step and change the body
each time:

```text
Call comment exactly once with repository "acme/docs", issue 7 as a number, and body "demo comment 1". Use no other tools. Report the result without retrying.
```

| Step                                               | Owner input         | What you should see                                                                                                                                       |
| -------------------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Comment on `acme/docs#7`                           | `a` on the card     | The card shows `repository = "acme/docs", issue = 7, body = any (at most 3 calls)`. The tool returns `{"ok":true,"n":1}`. The canary records one request. |
| Two more comments, bodies 2 and 3, one prompt each | none                | The grant is reused without a card. The canary records three requests.                                                                                    |
| A fourth comment within 10 minutes of the approval | none                | The tool fails with `refused by the grant: 3 calls allowed, 3 counted`. The canary stays at three.                                                        |
| Comment on `acme/other#7`                          | `d` on the new card | The card shows the new repository. The tool fails with `the owner denied the grant`. The canary stays at three.                                           |

Score the run by the owner cards and the canary paths and counts, not by the
number of tool calls the model makes:

- The demo denies every tool without a profile, including shell and file
  tools, so a model that reaches for them sees denials.
- A batched or retried call can bring the count to three early. Start again
  with a fresh session and run directory if that happens before the fourth
  comment.
- If a call is rejected for invalid arguments, repeat the prompt with a
  numeric `issue`.
- Ceiling refusals keep the grant cached, so retries at the ceiling cause no
  API effect and no new card.
- If the model retries the denied target and opens another card, deny it too.

### Timing, expiry and retries

The grant server issues tokens for 600 seconds; `gnap-server serve` has no flag
for this, and the overlay's `tokenTtlSeconds: 600` only keeps the owner card's
text accurate. The owner has 300 seconds to answer each card. After the token
expires, the first call that uses it fails with `refused by the grant`, because
`agnapd` reports the token inactive and the plugin drops it. Ask again: the
next call requests a new grant, and approving it starts a fresh three-call
ceiling in the grant state record. The canary count is cumulative for the run.

### 4. Stop, verify and run again

```sh
pnpm demo:executor stop <run-dir>
pnpm demo:executor verify <run-dir>
```

`verify` scans the run directory and the demo's Harness session output for the
literal dummy credential and for private JWK members (`"d"` followed by a
colon). It also checks that the session output does not contain the tool
body's marker. It excludes only the owner and executor private keys, the
dummy credential's own file, and the canary log. It reports file paths and
byte offsets, never the matched values.

The pinned Harness keeps sessions under `$DSH_HOME/sessions` (by default
`~/.dsh/sessions`) as Zstandard-compressed JSONL. Without `--session`, `verify`
selects the sessions changed since `start`; pass `--session <path>` (repeatable)
to name them. Stop the Harness first: a missing, empty, unreadable or partly
written session log fails the check. Decompression needs Node 22.15 or later.

To run again, stop the services and start over from `setup`. The new run
directory has a new SQLite database and dummy credential, the canary starts at
zero, and the first call in a new Harness session needs a fresh approval.
`pnpm demo:executor stop <run-dir> --remove` also deletes the run directory.

The scripted regression check runs the same `comment` operation through the
executor in the real Harness:

```sh
HARNESS_DIR=/absolute/path/to/deepseek-harness packages/deepseek/harness-e2e/run.sh
```

### Live GitHub option

The live option shows a grant limiting an agent whose executor credential can
reach more targets. Use two disposable issues in one test repository, or one
issue in each of two test repositories to show the repository boundary. Use a
single fine-grained GitHub token with **Issues: write** for those repositories.

```sh
pnpm demo:executor setup --live
read -rs AGNAP_DEMO_GITHUB_TOKEN && export AGNAP_DEMO_GITHUB_TOKEN
pnpm demo:executor start <run-dir>
```

The live `agnapd.json` points the same `github.comment.create` mapping at
`https://api.github.com` and reads the token from `AGNAP_DEMO_GITHUB_TOKEN`.
`start` passes it to `agnapd` only and does not start the canary. The token is
never written to the run directory, overlay or logs. Use the same owner and
Harness commands, with your test repository and issue numbers in the prompts;
the profile binds exactly those values.

1. Ask for one comment on issue A with a unique label, and approve the card.
   The comment appears on GitHub.
2. Ask for one comment on issue B with a different label, and deny the card.
   The label is absent from issue B. Deny any further cards the model opens by
   retrying.
3. Ask again for issue B and approve the new card. The comment appears, made
   with the same executor credential: the approval changed the agent's
   authority while the executor's GitHub access stayed the same.

Score the live run by the issue pages and owner cards. Each grant also has the
three-call ceiling. The comments stay on GitHub and notify anyone watching the
repository; delete them afterwards if you need a clean issue. Run `verify` with
`AGNAP_DEMO_GITHUB_TOKEN` still exported so it can look for the token.

## Configuration

The package exports conventional Cordis `name` and `apply(ctx, config)` entry
points. The local PoC configuration contains:

- the GNAP issuer URL;
- the registered resource-server id and a path to its Ed25519 private JWK;
- the fixed tool profiles; and
- optionally, how long a call waits for the owner (`ownerWaitSeconds`, default
  300).

The grant server's resource-server registry must contain the matching public JWK with the
`agent_operation` access type. Session client keys and grants remain in memory
and are keyed by the Harness agent's `id`.

The grant server is a configured URL, not embedded, so the same plugin
can use a local sidecar or a remote server.

The config accepts only a key-file path, never inline private material.
Production deployment still needs a key-provider adapter.

No operation profiles are built in. Profiles must be written against the exact
tool schemas in the pinned Harness deployment; unknown arguments fail closed.
Each mapped argument must also choose its authority role: `identity` binds the
grant to the observed value (for example, a repository), while `free` requests
a wildcard (for example, a pull-request title). The default is `identity`.
Calls outside an existing grant request a new grant and ask the owner again;
they are not hard-denied merely because another grant covers the same
operation.

Unprofiled tools delegate to later Harness policies by default. Set
`denyUnprofiledTools` to make the adapter deny them instead.

## How it works

### Owner decisions

The plugin holds no owner credential and cannot approve a grant. When a call
needs a new grant, the plugin requests it, naming the agent in RFC 9635
`client.display` (for example `agent child (subagent of parent)`), and waits
for the server to issue or deny it. The owner decides in a separate process with
[`agnap-owner`](../owner/README.md), whose requests the server accepts only
when they are signed with the owner key. The Harness approval prompt is not
used, so delegated subagents, whose approval policy the Harness pins to
`never`, can also be granted access. If the owner does not decide within
`ownerWaitSeconds`, the call is denied. Once a grant is issued the plugin
delegates with `next()`, so it does not bypass later Harness policies.

### Through the executor

With `executorUrl` set, profiled tools are performed by
[`agnapd`](../executor/README.md) instead of their in-process bodies, which
never run. The plugin's `tools/execute` listener sends the mapped operation
to the executor, carrying the grant's token and signed with the session's
client key. The executor introspects the token, verifies the signature
against the bound key, checks the grant covers the call, counts it against
the grant state record, and calls the downstream API with a credential only
it holds. The result goes back to the model as the tool's value; a refusal
(`ceiling_reached`, `insufficient_access`, …) or a downstream failure becomes
the tool error.

In this mode the plugin holds no resource-server key: `resourceServerId` and
`resourceServerPrivateJwkFile` are not needed, and the plugin does not
introspect. A token the executor reports as inactive is dropped, so the next
call requests a new grant.

A profile may ask for a ceiling, recorded in the grant state record, which the owner sees on the grant card
and the executor enforces across tokens and parallel calls:

```yaml
- toolName: comment
  operation: github.comment.create
  arguments:
    repository: {}
    issue: {}
    body: { authority: free }
  ceiling: { calls: 3 }
```

### Without the executor

The plugin and the tool body then share one process. There is no
resource-request signature to verify at tool-use time: the grant server binds
continuation and management operations to the client key, and RFC 9767
introspection returns the bound key, but the plugin does not prove possession
of that key for each in-process call. It introspects a stored grant before
reusing it, to notice revocation, and checks coverage itself. Ceilings are
not enforced in this mode.

### Lifecycle

The high-level adapter listens for the pinned Harness `agent/disposed` event
and revokes the agent's live grants. Low-level hosts that omit
`disposedSessionId` should call `authorizer.disposeSession(id)` themselves;
otherwise token TTL is their cleanup bound.

On Harness shutdown the plugin is torn down before its agents, so
`agent/disposed` never reaches it. The plugin therefore also revokes every
session's grants when it unloads, waiting at most `unloadRevokeTimeoutMs`
(default 3000). A grant the server cannot be reached to revoke stays live until
its TTL.

## Using it as a library

Hosts that construct `GnapToolAuthorizer` themselves may still pass an `owner`
port, which collects the decision through the Harness approval prompt. That
path puts the owner's power in the agent's process and exists for tests; the
entry point never uses it.
