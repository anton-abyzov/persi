# Native Android client spec (Kotlin, Compose, OkHttp WS, kotlinx.serialization)

Source of truth is the TypeScript runtime in `packages/client-runtime` plus `packages/contracts`. The Expo app at `apps/mobile` uses that runtime directly. The native iPhone app ships the same protocol in `apps/ios/SWCKit/Sources/{SWCTransport,SWCWire,SWCSync,SWCFeatures}`. It is the structural reference for the Kotlin port: the Kotlin wire module (`wire/`) mirrors `SWCWire` type for type and decodes the same fixtures. When either disagrees with the TypeScript, the TypeScript wins.

All paths are relative to `repositories/anton-abyzov/specwithcode`.

## Conflicts resolved

I checked each of these against the code.

- **Request `id` type.** The type allows `string | number` (effect `rpc/RpcMessage.ts:73,137,259,315`). The JS client sends numbers from a counter starting at 0 (`RpcClient.ts:217,273`). Send a JSON integer `id`. Then match the `requestId` on replies whether it comes back as a number or a string.
- **Acks are required.** On the server, every stream chunk write closes a latch and waits for `Ack`, unless the client disabled acks (`RpcServer.ts:119,199-201,409-433`). Without acks, a stream stalls after the first chunk.
- **Ticket query parameter.** It is literally `wsTicket` (`apps/server/src/auth/EnvironmentAuth.ts:408`), and the server tests use it (`websocketSession.test.ts:484`).
- **Capability locations.** `serverResolvedCommandContext` and `connectionProbe` are descriptor capabilities (`packages/contracts/src/environment.ts:101,217`). You can read them from `GET /.well-known/studio/environment` → `capabilities`, or from `config.environment.capabilities`. `shellResumeCompletionMarker` and `threadResumeCompletionMarker` are top-level `ServerConfig` fields (`packages/contracts/src/server.ts:803,810`).
- **Clerk Android callback.** The docs say `clerk://<applicationId>.callback` (`docs/operations/connect-setup.md:95-101`), and their table lists only the `com.specweave.studio*` ids. The production Play package is `com.specwithcode.android` (`apps/mobile/app.config.ts:109`), and the generated manifest declares `clerk://com.specwithcode.android.hosted-callback`. Unsure which one is right. Only Connect (phase 2) depends on it.

---

## 1. Connection modes

| Mode | Auth | Ship |
|---|---|---|
| **Direct pairing** (LAN, Tailscale, HTTPS host) | Bearer token, 30 days, no refresh | **v1** |
| Connect via relay (Clerk + DPoP P-256) | Clerk JWT → relay DPoP token → environment DPoP token | v2. The repo has no hosted relay or Clerk values (`.env.example`, `docs/operations/connect-setup.md:9-12`) |

### 1a. Direct handshake (v1)

**Step 1: parse the QR code or link.**
- A wrapper `studio://…?pairingUrl=<urlencoded>` contains the real link. Also unwrap `studio-dev:`, `specwithcode:`, and a `link=` param (`apps/mobile/src/features/connection/pairing.ts:73-91`, `PairingLink.swift`).
- The pairing link looks like `<origin>[/pair]#token=CODE`. Also accept `?token=CODE`; if both are present, the hash wins (`packages/shared/src/remote.ts:144-152,188-245`).
- Hosted form: `https://app/pair?host=<backendUrl>&label=<name>#token=CODE`. Target the `host` value.
- Manual entry is host plus code. A bare IP literal gets `http://`, anything else gets `https://` (`pairing.ts:30-43`).
- The code is 12 characters from `23456789ABCDEFGHJKLMNPQRSTUVWXYZ`. It is single-use and expires after 5 minutes (`apps/server/src/auth/PairingGrantStore.ts:270,289`).
- Keep only the origin. `httpBase = scheme://host:port`. For `wsBase`, map http→ws and https→wss.

**Step 2: read the descriptor.** `GET {httpBase}/.well-known/studio/environment` (no auth, 10 s timeout). Do this before spending the code.

```json
{"environmentId":"…","label":"…","platform":"…","serverVersion":"…","orchestrationProtocolVersion":2,"capabilities":{…}}
```

A missing `orchestrationProtocolVersion` means 1. Require exactly 2 (`environment.ts:14`, `connection/compatibility.ts:9-27`). If the server's version is greater than 2, tell the user to update the app. If it is less, tell them to update the server.

**Step 3: exchange the code for a token.** `POST {httpBase}/oauth/token`, `Content-Type: application/x-www-form-urlencoded`, with no Authorization and no DPoP header (`packages/contracts/src/auth.ts:246-337`, `apps/server/src/auth/http.ts:552-621`):

```
grant_type=urn:ietf:params:oauth:grant-type:token-exchange
&subject_token=<CODE>
&subject_token_type=urn:specweave-studio:params:oauth:token-type:environment-bootstrap
&requested_token_type=urn:ietf:params:oauth:token-type:access_token
&client_label=SpecWithCode%20Android&client_device_type=mobile&client_os=Android
```

Omit `scope` to receive the grant's scopes. If you do send it, the server intersects it with the grant, and an empty result fails with `scope_not_granted`.

The 200 response:

```json
{"access_token":"…","issued_token_type":"urn:ietf:params:oauth:token-type:access_token","token_type":"Bearer","expires_in":2592000,"scope":"orchestration:read orchestration:operate …"}
```

Errors:
- 401 `{"_tag":"EnvironmentAuthInvalidError","code":"auth_invalid","reason":"invalid_credential|device_reapproval_required|…","traceId":"…"}`
- 429 `{"code":"rate_limited","retryAfterSeconds":N}`, plus a `retry-after` header
- 400 with reason `invalid_scope` or `scope_not_granted`

**Step 4 (optional): check the session.** `GET {httpBase}/api/auth/session` with `Authorization: Bearer <t>` returns `{authenticated, scopes, permissions, sessionMethod, expiresAt, auth}`.

**Step 5: get a socket ticket before every socket open.** `POST {httpBase}/api/auth/websocket-ticket` with `Authorization: Bearer <t>` (the exact prefix `Bearer ` is required) and an empty body. The response is `{"ticket":"<b64url>.<sig>","expiresAt":"<ISO>"}`.

The ticket lasts 5 minutes (`SessionStore.ts:556`). It is a stateless HMAC, so you can reuse it until 30 s before expiry, as Swift does. Never store it.

**Step 6: open the socket.** No cookies or subprotocol; the only header is the `User-Agent` below. Open timeout is 15 s.

```
{wsBase}/ws?wsTicket=<ticket>&orchestrationProtocol=2&clientSurface=mobile&clientAppVersion=<v>&clientDeviceType=phone&clientOs=Android&clientOsMajorVersion=<n>&clientDeviceModel=<m>&connectionMethod=direct
```

`orchestrationProtocol=2` is mandatory. Without it the server answers HTTP 426 with `{"code":"orchestration_protocol_incompatible","orchestrationProtocolVersion":2}` (`apps/server/src/ws.ts:690-694,3373-3392`). The `client*` params are optional and parsed leniently (`ws.ts:702-780`).

**Step 7: confirm the environment.** Send `subscribeServerConfig` with payload `{}`. The first chunk item is `{"version":1,"type":"snapshot","config":{…}}`. `config.environment.environmentId` must equal the paired id. If it differs, fail with an environment mismatch (`client-runtime/src/rpc/session.ts:457-465`). The session is established once this snapshot arrives.

**Route safety.** Before sending a token to a saved route, re-check that `descriptor.environmentId` is the expected one (`connection/resolver.ts:334-339`). Plain-http routes are acceptable only when the user paired them by hand. Routes the server advertises must be HTTPS or loopback (`resolver.ts:191-196`, `connection/routes.ts:29-38`).

### 1b. Connect handshake (v2, summary)

1. **Clerk token.** Get a Clerk JWT from template `studio-relay` with skipCache. Its `aud` is `studio-code-relay`, and `sub` is the account id.
2. **Relay DPoP token.** `POST {relay}/v1/client/dpop-token`, form-encoded, with a `DPoP` proof that has no `ath`. Fields:
   - `grant_type=…token-exchange`
   - `subject_token=<clerk jwt>`
   - `subject_token_type=urn:ietf:params:oauth:token-type:jwt`
   - `requested_token_type=…access_token`
   - `resource=<relay origin>`
   - `scope=environment:connect`
   - `client_id=studio-mobile`
   - `device_id` (optional)

   The response has `token_type:"DPoP"` and `expires_in:1800`.
3. **List machines.** `GET {relay}/v1/environments` with `Authorization: Bearer <clerk jwt>`. The response is `{environments:[{environmentId,label,endpoint:{httpBaseUrl,wsBaseUrl,providerKind},linkedAt}]}`.
4. **Bootstrap credential.** `POST {relay}/v1/environments/{id}/connect` with `Authorization: DPoP <relay token>`, a `DPoP` proof that includes `ath`, and body `{"clientKeyThumbprint":"<jwk thumbprint>"}`. The response is `{endpoint, credential, expiresAt}`.
5. **Environment token.** `POST {httpBaseUrl}/oauth/token` with the same form as the direct path, `subject_token=<credential>`, and a `DPoP` proof without `ath`. The result is a DPoP-bound token.
6. **Environment calls.** Every call to the environment sends `Authorization: DPoP <envtoken>`, a fresh `DPoP` proof with `ath`, and `x-studio-orchestration-protocol: 2`. Open the socket the same way as direct, with `connectionMethod=relay`.

DPoP proof format:
- Header: `{"typ":"dpop+jwt","alg":"ES256","jwk":{kty,crv,x,y}}`
- Payload: `{htm,htu (no query or hash),jti:uuid,iat,ath?}`
- Signature: raw 64-byte R‖S, not DER. Convert JCA output.
- The server accepts `iat` up to 5 s in the future and up to 300 s old. `jti` is single-use.
- Thumbprint: `b64url(SHA256('{"crv":"P-256","kty":"EC","x":"…","y":"…"}'))` (`packages/shared/src/dpop.ts:70-181`).

## 2. RPC framing

Effect RPC 4.0.1 with `RpcSerialization.layerJson` (client `session.ts:339`, server `ws.ts:3484`).
- One text frame is one JSON document. Send one object per frame.
- When reading, accept an object or an array (a batch).
- There is no hello or auth frame.
- Send `headers: []`.

Client to server:

```json
{"_tag":"Request","id":0,"tag":"server.getConfig","payload":{},"headers":[]}
{"_tag":"Ack","requestId":0}
{"_tag":"Interrupt","requestId":0}
{"_tag":"Ping"}
```

Server to client:

```json
{"_tag":"Chunk","requestId":1,"values":[{…},{…}]}
{"_tag":"Exit","requestId":0,"exit":{"_tag":"Success","value":{…}}}
{"_tag":"Exit","requestId":0,"exit":{"_tag":"Failure","cause":[{"_tag":"Fail","error":{"_tag":"EnvironmentAuthorizationError","message":"…","requiredScope":"…"}}]}}
{"_tag":"Pong"}
{"_tag":"Defect","defect":…}
```

A failure `cause` element is one of:
- `{"_tag":"Fail","error":{…}}`, a typed error with a `_tag`
- `{"_tag":"Die","defect":…}`
- `{"_tag":"Interrupt","fiberId":…}`

Rules:
- **Pending requests.** Keep a `Map<id, Pending>`.
- **Unary calls** end with one `Exit`. Use a 30 s timeout.
- **Streams** send zero or more `Chunk`s, then `Exit`. Ignore `value` on a stream's `Exit`; it is presumably `null` from `Schema.Void`, but unsure.
- **Acks.** After you process each `Chunk`, send `Ack{requestId}`.
- **Leaving a screen.** Send `Interrupt` for its subscriptions.
- **Keepalive.** As Swift's `RpcSocket` does: a heartbeat every 10 s, skipped when a `Chunk` or `Exit` arrived within the last 5 s. A heartbeat sends `Ping`; with no `Pong` after 2 s it pings once more, and with none 2 s later the socket is closed (`transport/RpcSocket.kt`). A silent peer is noticed within about 14 s, inside the live relay's 20 s grace. Sockets on the default interval share one 10 s phase.
- **`Defect` frame.** Fail every pending request and reconnect.
- **Socket drop.** Every in-flight request fails, and the wire does not resume. Reconnect, then re-subscribe with `afterSequence`.

Encoding (`Schema.toCodecJson`):
- **Optional keys.** Omit them when absent. Send `null` only for `NullOr` fields.
- **Dates** are ISO-8601 strings.
- **Ids** are non-empty strings.
- **Sequences** are ints.
- **Unions** are discriminated by `kind`, `type`, or `_tag`.
- **Unknown data.** Use `Json { ignoreUnknownKeys = true; explicitNulls = false; coerceInputValues = true }`. Give every sealed union a fallback `Unknown` subclass through a custom `JsonContentPolymorphicSerializer`. Decode each `values[i]` on its own, so one bad item does not kill the stream. Still advance the sequence for unknown events.
- **Generated ids.** `commandId`, `messageId`, and new `threadId` are client-generated UUIDv4. `commandId` is the idempotency key, so keep it the same when you retry a command. A send that carries an utterance id (a voice or notification reply) uses `utterance-<uuid>` as its `commandId` and the lowercased uuid as its `messageId`, so the same utterance delivered twice runs once.
- **User-Agent.** Every HTTP request and WebSocket handshake that names none of its own sends `SpecWithCode/<x.y.z> (Android; build <code>)` (`transport/PhoneUserAgent.kt`). The server reads the version with `SpecWithCode/(\d+\.\d+\.\d+)`, so the product token is a protocol value. Until the app calls `PhoneUserAgent.install` the value is `SpecWithCode (Android)`.

## 3. Methods the app calls

Tags are in `packages/contracts/src/rpc.ts:430-700`, `orchestrationV2.ts:3870-3884`, `projectWorkspace.ts`, `voiceMethods.ts` and `voice.ts`. In the Kotlin code they are `RpcMethod` (`wire/Rpc.kt`), `ProjectLinkMethod` (`wire/ProjectLink.kt`) and `VoiceMethod` (`wire/Voice.kt`). Unary calls unless marked as a stream.

| Purpose | Call | Payload | Result |
|---|---|---|---|
| Config + models | `subscribeServerConfig` (stream) | `SubscribeServerConfigInput` `{}` | `{"version":1,"type":"snapshot","config":ServerConfig}`, then `providerStatuses`, `settingsUpdated`, … (`server.ts:990`) |
| Liveness probe | `server.probe` if `capabilities.connectionProbe`, else `server.getConfig` | `{}` | `{}` / `ServerConfig` |
| Settings | `server.getSettings` / `server.updateSettings` | `{}` / `UpdateServerSettingsInput{patch}` | `ServerSettings` |
| Shell list (cold) | HTTP `GET /api/orchestration/shell`, with the auth header and `x-studio-orchestration-protocol: 2`, 20 s timeout | — | `ShellSnapshot{schemaVersion,snapshotSequence,threads[],archivedThreads[],projects[]}` |
| Shell live | `orchestration.subscribeShell` (stream) | `{"afterSequence":N}`, plus `"requestCompletionMarker":true` only if `config.shellResumeCompletionMarker` | items: `synchronized`, `snapshot{snapshot}`, `project.updated{sequence,project}`, `project.removed{sequence,projectId}`, `thread.updated{sequence,location,thread}`, `thread.removed{sequence,location,threadId}` |
| Archived threads | `orchestration.getArchivedShellSnapshot` | `{}` | `ArchivedShellSnapshot{snapshotSequence,threads[]}` |
| Find threads by content | `orchestration.searchThreads` | `SearchThreadsInput{query,limit}`: query trimmed, 2 to 200 characters; limit 30 | `SearchThreadsResult{matches[{threadId,snippet,messageCreatedAt?}]}`, that machine only; a match that does not decode is dropped |
| Thread (cold) | HTTP `GET /api/orchestration/threads/{id}`, same headers; 404 means the thread was deleted | — | `{snapshotSequence,projection,historyCursor?,hasMoreHistory?}` |
| Thread live | `orchestration.subscribeThread` (stream) | `{"threadId":"…","afterSequence":N}`, plus `requestCompletionMarker` if `config.threadResumeCompletionMarker`, `acceptBoundedSnapshot`, `boundLongTurns` | items: `synchronized`, `snapshot{snapshotSequence,projection,…}`, `event{sequence,event:{id,threadId,occurredAt,type,payload}}` |
| Projection refetch | `orchestration.getThreadProjection` | `{"threadId":"…"}` | `ThreadProjection` |
| Full item output | `orchestration.getTurnItem` | `GetTurnItemInput{threadId,itemId,revision?,field?,offset?}`; `field` (`output`, `input` or `body`) and the UTF-16 `offset` read one page | `GetTurnItemResult{item?,page?,truncated?}` |
| Send message | `orchestration.dispatchCommand` | see below | `{"sequence":N}` |
| New thread | `orchestration.launchThread` | see below | `{threadId,projection,resumed}` |
| Approve / answer | `dispatchCommand` `runtime-request.respond` | see below | `{sequence}` |
| Stop | `dispatchCommand` `run.interrupt` | see below | `{sequence}` |
| Coordinator message | `projects.coordinatorSend` | `CoordinatorSendInput{projectId,commandId,prompt,attachments?,sourceThreadId?,spoken?}`; `spoken` only to a machine reporting `spokenCoordinatorSend` | `CoordinatorResult{threadId,created}` |
| Coordinator start | `projects.coordinatorStart` | `CoordinatorStartInput{projectId,commandId,prompt?}` | `CoordinatorResult` |
| Project workspace | `projects.workspaceRead` | `{projectId}` | `WorkspaceReadResult` |
| Increment progress | `projects.threadIncrementProgressRead` | `{threadId,…}` | raw object |
| Edit a project | `projects.mutate` | `ProjectUpdateCommand` | `ProjectShell` |
| New project | `projects.createNew` | `CreateNewProjectInput` | `CreateNewProjectResult` |
| Scratch project | `projects.ensureScratch` | `{}` | `{projectId}` |
| Attach a file | `attachments.createUploadUrl` | `{type,name,mimeType,sizeBytes}` | an upload ticket; the bytes then go to the signed URL over HTTP |
| Ask about a recorded memo | `attachments.createUploadUrl` | `{type:"audio"\|"video",consent:true,name,mimeType,sizeBytes}`, only after the person agrees | an upload ticket; the reply to the signed upload is `{answer,request}` (`LiveSessions.analyzeRecording`) |
| Asset link | `assets.createUrl` | `{resource}` | `{relativeUrl}` |
| Devices | `subscribeDeviceState` (stream) | `{}` | `DeviceServiceState` |
| Access card | `access.answerRequest` | `AccessAnswerRequestInput{threadId,turnItemId,answer}` | void |
| Linked project | `projectLink.takeover` / `projectLink.acceptStandby` / `projectLink.syncStatus` | `ProjectTakeoverInput` / `ProjectAcceptStandbyInput` / `ProjectLinkSyncStatusInput` | `ProjectTakeoverResult` / ignored / `ProjectLinkSyncStatus` |
| Voice | `voice.status`, `voice.liveStart`, `voice.liveStream` (stream), `voice.liveSend`, `voice.liveEnd`, `voice.synthesize`, `voice.transcribe`, `voice.ask`, `voice.reply` | `LiveSessionRequest`, `LiveSessionRef`, `LiveSendInput` (at most 25 messages), `VoiceTranscribeRequest` (16 kHz PCM, 3,200 to 1,920,000 bytes), `VoiceAskInput`, `VoiceReplyInput` | `VoiceStatus`, `LiveSessionInfo`, `LiveDownlink` chunks, `LiveSendResult`, `LiveEndResult`, `VoiceSynthesizeResult`, `VoiceTranscribeResult`, `VoiceAskResult`, `VoiceReplyResult` |

Live voice messages are single-key objects: uplink `{"audio":{"seq","pcm"}}`, `{"interrupt":{}}` or `{"close":{}}`; downlink `audio{pcm}`, `speechStarted{}`, `heard{text}`, `interrupted{}`, `voice{id}` or `ended{reason?}`, with `ended` always last. A message with no key or more than one is a decode error. PCM is 24 kHz mono 16-bit little-endian, standard padded base64. A refusal is `VoiceConverseError{reason,message,fallback}`; `fallback:"builtin"` means carry on with `voice.ask` and `voice.reply`.

**Live stream (GPT-Live relayed through the computer).** The phone's side is `sync/RpcLiveRelayChannel.kt`, a port of the iPhone's `RpcLiveRelayChannel`:

1. `voice.liveStart` with `LiveSessionRequest{turnId,locale,surface:"phone",voice?}`. `turnId` is a lowercased UUID, new per turn; a retry with the same id returns the session already open. `locale` is the phone's language as a BCP 47 tag; `voice` is the chosen live voice, omitted for the computer's default. A `Closed`, `TimedOut` or `Unreachable` failure is retried every 250 ms for 20 s; nothing is retried after the turn was stopped, since a late start would end a newer session. The answer `LiveSessionInfo{sessionId,secondsLeft,nextSeq,…,voice?}` gives the first uplink seq.
2. `voice.liveStream` with `LiveSessionRef{sessionId}` at once. Each chunk value is one `LiveDownlink`; an undecodable value is skipped. After a drop the stream is subscribed again on the same session until 20 s pass with no value, then the turn ends as `unreachable`. `ended{reason}` ends the turn; a `ServerError` (`not-found`, a refusal) ends it at once.
3. `voice.liveSend` with `LiveSendInput{sessionId,messages}`: audio in batches of 5 frames of 20 ms, or a shorter batch after 100 ms; one call in flight; at most 25 messages per call. A failed call is sent again unchanged (the computer drops seqs below its `nextSeq`) until 20 s pass; after a success, queued audio below the returned `nextSeq` is dropped. At most 250 messages wait while the line is down, the oldest audio first to go. `interrupt` goes ahead of queued audio, or on its own call when one is in flight, retried only within 1 s. `close` is the last message; nothing is sent after it.
4. Error causes: an authorization error starting with "Locked-phone voice is turned off on this machine." is `lockedOff`; a `VoiceConverseError` maps by its reason; any other authorization error, and a refused login (`NeedsRepair`), is `needsUnlock`; anything else is `unreachable`. A call cancelled by the transport while the turn still runs ends it as `unreachable`, or quietly during a hang-up.

Uplink audio is 24 kHz mono 16-bit little-endian PCM in 20 ms frames (480 samples), sent only while the phone hears speech: frames under -45 dBFS stop after a 1.5 s hangover, and the 300 ms before speech returns goes first. Seqs count only frames sent. Up to 150 frames said while the session opens are sent once it is open, from `nextSeq`. After the phone stops a reply (a tap, or -38 dBFS for 120 ms inside 200 ms while it plays), downlink audio is not played until `interrupted{}` arrives or 1.2 s pass; `speechStarted{}` stops only a reply that plays and is not held. `voice{id}` names the voice of the audio that follows.

The app opens a chat with `GET /api/orchestration/threads/{id}/bounded` (the recent window, `historyCursor`, `hasMoreHistory` and an optional `windowTurnStart`); a plain 404 without the machine's `EnvironmentResourceNotFoundError` body means an older machine, which gets the full `GET /api/orchestration/threads/{id}`. Older pages come from `GET /api/orchestration/threads/{id}/history?cursor=<historyCursor>` and merge as client-runtime's `threadHistoryMerge.ts` does (`sync/ThreadHistory.kt`); `subscribeThread` sends `acceptBoundedSnapshot: true`.

**Applying stream updates.** Upsert by `id`. Skip anything with `sequence <= lastSequence`.

Thread events carry the full new entity in `payload`:
- `turn-item.updated` → TurnItem
- `message.updated` → ConversationMessage
- `run.created` / `run.updated` → Run
- `runtime-request.updated` → RuntimeRequest
- `thread.*` → thread

Render chat from `projection.visibleTurnItems`. Each row is `{position, visibility, sourceThreadId, sourceItemId, item}`. `sync/ThreadReducer.kt` re-derives the rows after each event as `packages/client-runtime/src/state/orchestrationV2Projection.ts` does, and `sync/ThreadHistory.kt` merges older pages.

**TurnItem types for the MVP.** Each item has `type`, `id`, `ordinal`, `status`, `title`, `startedAt`, `completedAt`, and `updatedAt`, plus:
- `user_message`: `text`, `attachments`
- `assistant_message`: `text`, `streaming`
- `reasoning`
- `proposed_plan`: `markdown`
- `command_execution`: `input`, `output?`, `exitCode?`
- `file_change`: `fileName`, `additions`, `deletions`
- `approval_request`: `requestId`, `requestKind`, `prompt?`, `appName?`, `options?[{decision,label,warning?}]`
- `user_input_request`: `requestId`, `questions[{id,header,question,options[{label,description,value?}],multiSelect?,allowCustomAnswer?}]`

Anything else renders as a generic row.

**ThreadShell fields for the list.** `id, projectId, title, status, modelSelection{instanceId,model}, runtimeMode, latestVisibleMessage{role,text,updatedAt}|null, pendingRuntimeRequest|null, activeRunId|null, activeWork|null, updatedAt, archivedAt|null`. A working row shows `activeWork.kind` in plain words ("Running a command", "Waiting on a subagent"), never `activeWork.label`, which is a command line or a prompt. An older machine sends no kind but fixed labels such as `a subagent`, which name one.

**Models.** Use `config.providers[]`, a `ServerProvider` list (`server.ts:273-354`). Each provider has `instanceId`, `displayName?`, `enabled`, `installed`, `status`, `message?`, and `models[{slug,name,aliases?,badge?,isCustom?,toolCalls?,capabilities{optionDescriptors}}]`. Offer a provider's models only when it is enabled, installed and its status is `ready` (`sync/ModelChoices.kt`). Coordinator choices should drop a model whose `toolCalls` is `false`; an absent flag is allowed, matching the server's coordinator check. The wire reads the flag; the coordinator picker filter lives in sync.

**Send a message** (requires `capabilities.serverResolvedCommandContext == true`):

```json
{"type":"message.dispatch","commandId":"<uuid>","createdBy":"user","creationSource":"mobile","threadId":"<id>","messageId":"<uuid>","text":"hello","attachments":[],"deliveryIntent":"auto","dispatchMode":{"type":"start_immediately"}}
```

If that capability is missing:
- With an active run, send `dispatchMode:{"type":"queue_after_active"}` and no `deliveryIntent`.
- Otherwise send `start_immediately`.

An active run is the last run whose status is in `{preparing, starting, running, waiting}`.

**Launch a thread:**

```json
{"commandId":"<uuid>","creationSource":"mobile","threadId":"<uuid>","projectId":"<id>","title":"<first 72 chars>","generateTitle":true,"modelSelection":{"instanceId":"<id>","model":"<slug>","options":[]},"runtimeMode":"approval-required","interactionMode":"default","workspaceStrategy":{"type":"root"},"initialMessage":{"messageId":"<uuid>","text":"…","attachments":[]}}
```

`options` is an array of `{id, value}`, where `value` is a string or a boolean. Older servers sent an object of option values; the app reads both and writes only the array.

`runtimeMode` is one of `approval-required`, `auto-accept-edits`, `auto`, `full-access`.

**Approve:**

```json
{"type":"runtime-request.respond","commandId":"<uuid>","threadId":"<id>","requestId":"<id>","decision":"accept"}
```

`decision` is one of `accept`, `acceptForSession`, `acceptAlways`, `decline`, `cancel`. Show only the options the item lists; if it lists none, show accept and decline.
- A pending request is one in `projection.runtimeRequests` with `status == "pending"`, and its `kind` is not `user_input`, `auth_refresh`, or `dynamic_tool_call`.
- Enable the buttons only when `responseCapability.type == "live"`.

**Answer questions:** the same command with `"answers":{"<questionId>":"<value>"|["…"]}` instead of `decision`. Only an optional multi-select (`multiSelect:true`, `required:false`) opens with its `recommended` options ticked; elsewhere "Recommended" is only a label.

**Stop:**

```json
{"type":"run.interrupt","commandId":"<uuid>","threadId":"<id>","runId":"<activeRunId>","holdQueue":true}
```

**Scopes.** Reads need `orchestration:read`. Mutations need `orchestration:operate`. Check `/api/auth/session` `scopes` and disable mutating UI when `operate` is missing.

**Persi routing.** Each copy of a linked project carries a `coordinatorBinding`. Its `routineOwner` is true on the copy that runs the project's routines and absent on a binding from before machines settled a runner. The iPhone's fresh pick of Persi's copy, among ready copies, takes the routine owner first (`SWCSync/AideLink.swift`); Android decodes the flag but does not use it for the pick yet.

### 3a. Tolerance

A newer machine must never empty a list or fail a screen:

- **Shell threads are lossy.** In a shell snapshot, a thread in `threads` or `archivedThreads` that does not decode (or is `null`) is dropped and the rest are kept. `projects` stays strict.
- **Lossy arrays.** `providers`, `models`, `directEndpoints`, `searchThreads` matches and similar forward-compatible arrays drop elements this build cannot read.
- **Lenient fields.** A field in a newer shape reads as absent, not as a failure: `toolCalls`, `routineOwner`, `machineNicknames.*.color` (an unknown hue reads as none), `teamRules`, settings entries, an unknown live voice `provider` (reads as GPT-Live).
- **Open enums.** Statuses, kinds and types are open strings with an unknown case; unknown events still advance the sequence.
- **Extra keys** are ignored, so new fields such as `answeredBy` on cards never fail a decode.

### 3b. Error text

A tagged error's `message` is a getter, so it rarely crosses the wire. The app builds the text as `ServerError.from` (`wire/Core.kt`) does:

- `ProjectWorkspaceError`: the server's `detail` when present (for example `provider_unavailable` naming the provider and why), else the sentence for its `code`. The raw code never shows except in the last-resort "The project could not do that (<code>)."
- A Team rules refusal: `teamRulesRefusal.message`, then `teamRulesMessage`, then `message`.
- `AccessRequestError`: the sentence for its `reason`.
- `VoiceConverseError`: `reason` maps to the voice fallback cause (`no-live-key`, `monthly-cap`, then `upstream`, `busy`, `not-found` and `update-hold` as unreachable).

## 4. Credential storage

- **Bearer token.** Store it with an AES-GCM key held in Android Keystore (`KeyGenParameterSpec`, non-exportable), and keep the ciphertext in DataStore. EncryptedSharedPreferences is deprecated, though still workable on minSdk 24.
- **Catalog.** Mirror Expo's `studio.connection-catalog.v1`. Each entry is `{connectionId:"bearer:<environmentId>:<origin>", environmentId, label, httpBaseUrl, wsBaseUrl, token, expiresAt}`. A second route for the same environment, such as Tailscale next to LAN, is a separate connectionId.
- **Never persist** the ws ticket or the pairing code.
- **Backups.** Exclude token storage from them: `android:dataExtractionRules` and `fullBackupContent` should exclude the datastore file, matching `secure_store_*_rules`.
- **DPoP key (v2).** Generate a Keystore EC P-256 key with `PURPOSE_SIGN` and SHA256. Export only the public x/y for the JWK, and convert the DER signature to R‖S. The same key must be used for the thumbprint and for every environment call afterwards.
- **Re-pairing.** Prompt for re-pairing on 401 `invalid_credential` or `device_reapproval_required`, and when `expiresAt` passes. The direct path has no refresh.

## 5. MVP screens

1. **Pair.** QR scanner (CameraX + ML Kit), manual host and code entry, and the `studio://` deep-link intent.
2. **Machines.** List with a status dot (connecting, online, blocked) and remove.
3. **Home.** Threads grouped by project, with search, status chip, pending-approval badge, and a new-thread FAB.
4. **New thread.** Project, model (from `config.providers`), runtime mode, and prompt, then launch.
5. **Thread.** Streamed `visibleTurnItems` with markdown and code blocks, approval and question cards, and a composer with send and stop.
6. **Settings.** Appearance, About, privacy policy and legal links (required by Play), and open-source licenses.

Since built: Connect sign-in and FCM agent alerts (`POST /v1/mobile/devices` with `platform:"android"`, `androidApiLevel`, `bundleId` and the FCM `pushToken`; see the README for the Firebase configuration). Since built as well: the ongoing agent activity card (`activity_*` keys, `liveActivitiesEnabled` in the registration). Since built too: files and attachments (`ui/files`, `sync/LiveSessions.kt`). Since built as well: voice (Talk, the reply voice, Scribe, memos and the GPT-Live relay; see the README). Deferred: diffs, share target, terminal, previews and widgets.

**Android config:**
- package `com.specwithcode.android`
- minSdk 24, target/compile 36, portrait
- permissions: `INTERNET`, `ACCESS_NETWORK_STATE`, `CAMERA`, and `POST_NOTIFICATIONS`
- deep link: `VIEW` for scheme `studio`, `singleTask`
- `network_security_config` that permits cleartext, since manual LAN `http://`/`ws://` pairings are an existing product path
- brand: Persi purple gradient (`#8E72E6`, `#5E3FB6`, `#28106A`) adaptive icon background, DM Sans font

**Reconnect policy** (the iPhone's `MachineConnection.Backoff`, `apps/ios/SWCKit/Sources/SWCTransport/MachineConnection.swift`):
- Delay is `0.5 s·2^failures`, times a random factor in `1 ± 0.2`, kept within 0.5 s and 300 s. A long outage probes every 4 to 5 minutes.
- Reset the failure count after 10 s of stable connection.
- A phone waiting for its owner's approval asks again every 4 s.
- On a network change (ConnectivityManager callback) or a return to foreground, retry immediately.
- A 429's `retryAfterSeconds` is the minimum delay.
- On 401, enter `blocked` and stop retrying.
- After any reconnect, mint a new ticket, re-run the HTTP snapshot, and re-subscribe with `afterSequence`.

## 6. Risks and unknowns

1. **Play listing and signing.** `com.specwithcode.android` is already set as the Play package for the Expo build. Unsure whether a listing and upload key exist. A native build must reuse the same Play App Signing upload key, or it cannot update that listing. Anton has to do the Play Console upload and publish himself.
2. **Schema drift.** The server adds fields and event types. Lenient decoding with `Unknown` fallbacks is mandatory. The HTTP bodies and the WS payloads are assumed to share the same JSON encoding (the `*Json` schema variants in `orchestrationV2.ts:2629,2981`), but this is unverified. Test against a live server.
3. **Stream `Exit.value`** on success is assumed to be `null`. Unverified.
4. **Connect blockers.** It needs Anton's Clerk publishable key, the `studio-relay` template, the relay URL, the correct Clerk callback form for `com.specwithcode.android`, the relay's DPoP scope mapping (`infra/relay/src/auth/RelayTokens.ts`, unconfirmed), and `FCM_SERVICE_ACCOUNT` for push. Push only works for Connect users, not LAN-only pairings.
5. **Cleartext LAN.** The bearer token travels unencrypted over `http://` on the LAN. Upstream accepts this for manual pairings only. Warn in the UI and prefer HTTPS or Tailscale.
6. **Not live-tested.** Every wire example here was built from code, not captured from a running server. Verify against a real server before building on it.