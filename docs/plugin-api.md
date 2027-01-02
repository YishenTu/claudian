# Plugin API (experimental)

Other Obsidian plugins can create, list and open Claudian sessions, send prompts to them, stop them, follow their output as it streams, read their replies, and answer their approvals and questions. A voice companion, for example, sends the user's transcript, speaks the reply as it arrives, and reads approvals aloud.

The API reports state and events as Claudian has them and makes no decisions for the caller: which streamed blocks to use, which approval options to offer, and how to present them are up to the client.

The API is experimental and may change in minor releases while `version` is `1`. Check the version and verify that each method exists before calling it. Older version 1 installations may lack newer methods. If `typeof api.listProfiles === 'function'`, both `createSession` and `openDraft` accept `profile`. Check `typeof api.markRead === 'function'` before relying on `title`, `review` or `background`. Older releases can ignore the background option and navigate to the session.

## Getting the API

The public Obsidian SDK types omit the runtime plugin manager. Use a local type
intersection for the member needed here. Put the type imports at file scope and
run the remaining statements inside your plugin's methods.

```ts
import type { App } from 'obsidian';

const app = this.app as App & {
  plugins: { getPlugin(id: string): { api?: ClaudianAPI } | null };
};
const claudian = app.plugins.getPlugin('realclaudian');
const api = claudian?.api;
if (api?.version !== 1) return; // Claudian is missing, disabled, still loading, or incompatible
```

Resolve the API when you need it rather than caching it across plugin reloads: disabling or updating Claudian replaces the plugin instance.

## Allowing access

The API is off by default. It works only while **Settings → General → Advanced → Allow other plugins to use the plugin API** is on. The setting applies at once, without reloading either plugin.

While it is off:

- `getActiveSessionId` and `getPendingInteractions` throw an error that says so. The other methods reject with the same error. `version` stays readable.
- No [workspace events](#turn-ended-event) fire. Events missed in the meantime are not sent later.

Tell your users to turn the setting on, and handle the error. It lets every other enabled plugin read sessions, send prompts as the user, answer approvals, and start sessions with profiles that skip approvals.

## Interface

```ts
interface ClaudianAPI {
  readonly version: 1;
  /** The session shown in the focused chat view, or null. */
  getActiveSessionId(): string | null;
  /** Most recently active first, excluding archived sessions by default. */
  listSessions(options?: {
    limit?: number;
    query?: string;
    projectId?: string;
    includeArchived?: boolean;
  }): Promise<{ sessions: SessionSummary[]; truncated?: true }>;
  /** Profile choices and availability, without prompts. */
  listProfiles(): Promise<readonly SessionProfile[]>;
  /** Current choices for a new session. */
  listSessionOptions(): Promise<SessionOptions>;
  /** Starts a background session with the first user prompt. */
  createSession(options: CreateSessionOptions): Promise<{ sessionId: string; status: 'started' | 'queued' }>;
  /** Opens a fresh composer for the user to review and send. */
  openDraft(options?: Partial<Omit<CreateSessionOptions, 'title'>>): Promise<void>;
  /** Shows the session, or adds a background tab without changing the selection. */
  openSession(sessionId: string, options?: OpenSessionOptions): Promise<void>;
  /** Clears an unread or error badge without opening the session. */
  markRead(sessionId: string): Promise<void>;
  /** Delivers text as the user's own prompt; `interrupt` without text only stops the session. */
  send(sessionId: string, options: { text?: string; mode?: 'queue' | 'steer' | 'interrupt' }): Promise<SendStatus>;
  /** The last finished turn's final reply as Markdown; empty when no turn has finished. */
  read(sessionId: string): Promise<string>;
  /** Approvals and questions awaiting the user, with every option the prompt offers. */
  getPendingInteractions(sessionId: string): PendingInteraction[];
  /** Answers a pending request as its on-screen prompt would. */
  answerInteraction(sessionId: string, interactionId: string, answers: Record<string, string | string[]>): Promise<void>;
}

type SendStatus = 'started' | 'queued' | 'steered' | 'uncertain' | 'interrupted' | 'idle';

interface SessionOptions {
  providers: Array<{
    provider: string;
    default?: true;
    models: Array<{
      id: string;
      default?: true;
      reasoning?: { options: string[]; default: string };
    }>;
  }>;
  projects: Array<{ projectId: string; name: string }>;
}

interface SessionProfile {
  name: string;
  description: string;
  provider: string;
  model: string;
  reasoning: string | null;
  permissionMode: string | null;
  unavailable?: string;
}

interface CreateSessionOptions {
  text: string;
  title?: string;
  profile?: string;
  provider?: string;
  model?: string;
  reasoning?: string;
  projectId?: string;
  linkedContentPath?: string;
}

type OpenSessionOptions =
  | { readonly background?: false; readonly focus?: boolean }
  | { readonly background: true; readonly focus?: false };

type SessionSummary = {
  sessionId: string;
  title: string;
  provider: string;
  /** The session shown in the focused chat view. */
  active: boolean;
  lastActivityAt: string;
  archived?: true;
} & (
  | { readonly status: 'idle'; readonly review?: 'unread' | 'error' }
  /** `awaiting-user` means an approval or question waits for an answer. */
  | { readonly status: 'running' | 'awaiting-user'; readonly review?: never }
);
```

### `listSessions`

Returns non-archived sessions by default, most recently active first. Each row includes an ISO 8601 timestamp in `lastActivityAt`. Use `status` to check whether a session is busy before sending.

For an idle session, `review` matches the tab badge. An unseen reply or a session the user marked unread has `review: 'unread'`. An unacknowledged failure has `review: 'error'`, even if a later API turn succeeds. A missing field means there is no review badge. Opening the session to view it, calling `markRead`, or sending a prompt from the composer clears the badge. This state lives in memory and resets when Claudian reloads. It does not record the outcome of every turn.

- `query` matches part of the title, ignoring case and surrounding whitespace. A blank query matches all titles.
- `projectId` restricts the results to one project, including an archived project. An unknown or blank ID rejects the call.
- `includeArchived: true` includes archived sessions and marks them with `archived: true`. You can read them by ID. They cannot receive messages.
- `limit` accepts any positive integer and defaults to 50. Claudian applies the filters before the limit and sets `truncated: true` when more matches exist.

### `listProfiles`

Returns the user's [profiles](profiles.md) as an array sorted by name. Each row includes the description, provider, model, reasoning level and permission mode. Models without a reasoning control have `reasoning: null`. Providers without permission modes have `permissionMode: null`. The optional `unavailable` field explains why the saved setup cannot be used as is. The response never includes profile prompts.

### `listSessionOptions`

Returns enabled providers, available models, supported reasoning levels and non-archived projects. The default provider and model carry `default: true`. If the new-chat provider has no available models, neither marker is present. When a model offers reasoning levels, `reasoning.default` is one of its options and is the level used when you omit `reasoning`. The call reads current choices each time and starts no session.

### `createSession`

Creates a background session and submits `text` as the user's first prompt. Call it only when the user intends to send. Opening the session is a separate step, so a failed reveal can be retried with the same ID. This example uses the ID chosen in the companion’s project picker (`selectedProjectId`).

```ts
if (!api.createSession || !api.listSessionOptions) return;
const { projects } = await api.listSessionOptions();
const project = projects.find(p => p.projectId === selectedProjectId);
const note = this.app.workspace.getActiveFile();
if (!project || !note) return;

const { sessionId } = await api.createSession({
  text: 'Summarize the linked note.',
  projectId: project.projectId,
  linkedContentPath: note.path,
});
await api.openSession(sessionId, { focus: true });
```

- Supply nonblank `text`. Claudian reads the options when you call `createSession`. As with `send`, the call skips live selections, session and profile mention expansion and composer command handling. The execution layer still recognizes `/compact` and omits linked content on that turn.
- Pass a nonblank `title` to name the session at creation. Claudian trims surrounding whitespace, skips automatic first-turn naming and keeps the title out of the prompt. The session menu also hides **Generate title** for a supplied title. Omit it for the usual automatic naming. Only `createSession` accepts `title`.
- Pass a nonblank `profile` name from `listProfiles()` to use its model, reasoning level, permission mode and prompt from the first turn. Names are case-insensitive. If a name is unknown or ambiguous, Claudian rejects the call before creating a session and lists the usable names in the error. A model or reasoning override applies to this session and preserves the profile prompt. If the saved model is unavailable, supply an available replacement model.
- Omit `profile` to use the new-chat profile. The same replacement-model rule applies to this default. An explicit provider requires a model. A model alone prefers the profile’s provider, then a unique match on another enabled provider. An explicit `reasoning` must be supported by that model. Choices apply to this session and leave saved defaults unchanged.
- Pass a live `projectId` to use its instructions and memory. Pass an existing vault-relative file or folder as `linkedContentPath` to include it on the first turn. By default the new session has no project, parent session or linked note.
- Invalid options reject before creation. If delivery fails after creation, the error carries the created `sessionId` and original `cause`. If the project is archived during creation and the session loses its membership, Claudian rejects the call without sending the prompt.
- A session can appear in `listSessions` while creation is still in progress. Calls to `send` for that session wait for the initial prompt to be accepted. If the initial submission fails, those waiting calls reject too.
- Check the session's project before retrying with `send`. Repeating `createSession` creates another conversation.
- `started` and `queued` mean Claudian accepted the prompt. Provider execution and completion happen separately. Use the turn-ended event and `read` for the reply.

### `openDraft`

Opens and focuses a fresh composer. If the chat view is restoring its tabs, the call waits for restoration and rejects if the view closes or restoration fails. After a failed restore, new calls reject until the view starts restoring again. All options are optional. The text stays editable, including slash commands. The editor normalizes Windows line endings to LF. The call returns no ID. Claudian creates a conversation only when the user submits the draft. Unsent text lives in memory and is lost on reload.

```ts
if (!api.openDraft) return;
await api.openDraft({ text: 'Summarize the key decisions in this note.' });
```

- Pass `profile` by name to open the draft with that profile selected in the model picker. The user can change the selection until the first message. The selected profile supplies the model, reasoning level, permission mode and prompt for that first turn.
- Profile, provider, model, reasoning, project and linked content choices follow the validation rules for `createSession` and leave saved preferences unchanged. Invalid options reject before a view opens or takes focus. With no profile, model or reasoning choice, the draft uses the usual new-tab defaults. With no project it starts outside any project. Omitting the linked path leaves normal automatic note linking in effect.
- Compact mode opens a separate tab. If the user starts a first send before or during navigation to another conversation, the draft keeps its tab while the send is pending so a failed send can restore the input.
- Wide mode replaces the preview. If the existing draft has unsent input and no compact tab of its own, the call rejects with `error.code === 'draft-conflict'`. This includes text or images in the main or side composer of a draft held for **New**. The same protection applies while a first message is being prepared and when Claudian has recovered it after a failed send. Leave the existing draft intact and let the user decide when to try again.
- If the user browses away from a wide draft and then narrows the pane, Claudian keeps the unsent draft in a compact tab and leaves the selected conversation active.
- A newer navigation request can supersede the call. Handle rejection without appending text to the active composer or sending it automatically. For links from outside Obsidian, use `openDraft` so the user can review the prompt before it runs.

### `openSession`

Shows the session the way the session list does: in the viewer of the wide layout, or in a tab of the compact layout, reusing the tab that already shows it. When no chat view exists, one opens at the configured placement. `{ focus: true }` also reveals the chat view and focuses its composer. Without it, Claudian does not activate the view itself, but showing a session follows the same path as a click in the session list: a session already open in another tab or view is revealed there, and a pending approval or question takes focus as it does on screen. It rejects when the session does not exist or is archived.

Pass `{ background: true }` to add a tab without selecting it, revealing the chat view or marking the session as read. If a tab already holds the session, the call leaves it in place. If the session is only shown in a wide preview, the call retains a tab in that pane so navigating away keeps the session open. If no chat view exists, Claudian creates one at the configured placement without activating it. The call waits for tab restoration. In wide mode the current preview stays in place and the new tab appears when you return to compact mode. Background tabs follow the same startup restoration setting as other tabs. Combining `background: true` with `focus: true` rejects the call.

```ts
if (typeof api.markRead !== 'function') return;
const { sessionId } = await api.createSession({
  title: 'Weekly digest',
  text: 'Summarize this week’s project notes.',
});
await api.openSession(sessionId, { background: true });
```

### `markRead`

Call `await api.markRead(sessionId)` when the user has seen the reply or error in your plugin. It clears the same badge shown in Claudian without changing focus, stopping work or answering pending questions and approvals. Calling it again is harmless. Missing and archived sessions reject the call. Fetching the reply with `read` leaves the badge unchanged.

### `send`

The text arrives as an ordinary user prompt and bypasses composer processing, as described under `createSession`. The session runs on its own provider, model and reasoning settings, and it does not need to be open in a tab.

| `mode` | Behavior | Status |
|---|---|---|
| `queue` (default) | Starts a turn or waits for the current reply, pending interactions and the user's queued input. Background tasks can continue. | `started`, `queued` |
| `steer` | Joins the running turn. Without a turn to join, it is queued instead. | `steered`, `uncertain`, or the `queue` statuses |
| `interrupt` | Stops the session's work like the Stop button, then delivers the text first. | `interrupted`, or the `queue` statuses when nothing was running |

- `text` is required, except that `{ mode: 'interrupt' }` without text only stops the session (`interrupted`, or `idle` when nothing was running).
- `uncertain` means a steer may or may not have reached the provider. Do not resend it.
- `send` resolves as soon as the text is accepted; it does not wait for the reply. Use the turn-ended event below.
- Accepted text that is still waiting survives a reload and is sent the next time the vault opens. It can still be dropped before delivery, for example when the user stops the session. Claudian then shows the user a notice; the API does not report it.
- It rejects when the session does not exist or is archived, or when `text` is missing or empty.
- If the agent asks for permission or a question during the turn, the turn waits until the user answers on screen.

### `read`

Returns the final answer of the last finished turn as Markdown: the text the agent wrote after its last piece of work, without progress commentary, tool calls or thinking. A turn still running is not included, even after a prompt was steered into it. When a turn produced no text, it returns `(interrupted)`, `(error)` or `(no reply)`. Stripping Markdown, for example for speech, is up to the caller.

### `getPendingInteractions` and `answerInteraction`

Each pending request lists its questions exactly as the on-screen prompt shows them. An approval is one question whose options carry a `decision`; a question from the agent can hold several questions.

```ts
interface PendingInteraction {
  interactionId: string;
  kind: 'approval' | 'question';
  /** Approvals only. */
  toolName?: string;
  description?: string;
  decisionReason?: string;
  blockedPath?: string;
  questions: Array<{
    id?: string;
    header: string;
    question: string;
    detail?: string;
    options: Array<{
      label: string;
      value: string;
      description?: string;
      /** Approvals: 'allow', 'allow-always', 'deny', 'cancel' (deny and stop the turn); absent for provider-specific options. */
      decision?: string;
    }>;
    multiSelect: boolean;
    /** Free-text answers are accepted. */
    isOther: boolean;
    /** The on-screen prompt masks the typed answer. */
    isSecret: boolean;
  }>;
}
```

Every option is listed, including "Always allow"; which ones to offer is the caller's choice.

`answers` holds one entry per question, keyed by its `id`, else its `question` text:

- A single-select answer is one option `value`, or free text when `isOther` is `true`.
- A multi-select answer is a non-empty array of option values, which may include one free-text entry when `isOther` is `true`.

`answerInteraction` rejects answers the prompt could not submit, and requests that are no longer pending. When a question is answered after its turn has moved on, it resolves only once the answer is delivered and rejects if delivery fails. The on-screen prompt closes either way it is answered.

Only the session's main transcript is covered; a side chat's requests are answered on screen.

## Turn-ended event

Claudian fires a workspace event when a session finishes its turn and any work the
turn left running. This custom event is absent from the SDK's workspace overloads;
describe it locally and register the returned event reference for unload cleanup:

```ts
import type { EventRef, Workspace } from 'obsidian';

const workspace = this.app.workspace as Workspace & {
  on(name: 'claudian:turn-ended', callback: (event: { sessionId: string }) => void): EventRef;
};
this.registerEvent(workspace.on('claudian:turn-ended', async ({ sessionId }: { sessionId: string }) => {
  if (sessionId !== mySessionId) return;
  const reply = await api.read(sessionId);
  // speak or display the reply
}));
```

The event fires for every session and every turn, whether it was started from the chat view, by another agent, or through this API. Filter by `sessionId`.

## Turn progress event

`claudian:turn-progress` fires for every change to a streamed block, as Claudian receives it, without throttling or filtering:

```ts
type TurnProgress =
  | { sessionId: string; kind: 'text' | 'thinking'; messageId: string; blockIndex: number; text: string }
  | { sessionId: string; kind: 'tool'; messageId: string; toolId: string; toolName: string; status: 'running' | 'completed' | 'error' | 'blocked' };
```

- `text` holds everything so far in the block, so a missed event loses nothing. A new block has a new `blockIndex` within the same `messageId`.
- Notices and errors arrive as text, as the transcript shows them: each is a block of its own.
- A reply the provider produced in the background, outside a turn Claudian started, streams the same way.
- Text written before a tool call streams too. Claudian does not mark which block is the final answer; `read()` returns it once the turn ends.
- Subagent output is not included. Listeners run for every chunk and must stay cheap.

## Interaction events

`claudian:interaction-requested` fires with `{ sessionId, interactionId }` when an approval or question starts waiting for the user. `claudian:interaction-settled` fires with the same payload when it stops waiting, whether it was answered on screen or through the API, dismissed, or stopped with its turn.

## Example: one spoken exchange

```ts
const sessionId = api.getActiveSessionId();
if (!sessionId) return;
await api.send(sessionId, { text: transcript });
// ...the 'claudian:turn-ended' listener reads and speaks the reply.

// The user talks over the reply:
await api.send(sessionId, { text: newTranscript, mode: 'interrupt' });
```
