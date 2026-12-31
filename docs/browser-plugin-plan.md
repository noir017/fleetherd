# Browser plugin design

English | [简体中文](zh-CN/browser-plugin-plan.md)

**Superseded on 2026-12-31.** The browser plugin supports BrowserMux only and has a repository of its own, [fleetherd-browsermux](https://github.com/noir017/fleetherd-browsermux), whose `docs/design.md` is the current design. The BrowserContext registry, the tool adapters and the `plugins/browser/` items below will not be built here. This page is kept for the record.

Open the browser an agent is using directly from a topic, complete a login or check progress, then return to chat. The [gateway architecture](gateway-plugin-plan.md) supplies identity, UI containers and host channels. See D01, D02 and the R items in the [backlog](super-agent-tasks.md).

## 1. Entry points and concurrent input

1. Registration adds a topic toolbar entry without opening a panel. Offer a choice for multiple bindings. Open in the right workspace with full screen and separate-tab options. Use full screen on phones.
2. An agent can request help via a session-scoped MCP tool with a reason and an existing browser reference. Attribute the card, show the reason and open the same view on click. Offer reconnection for stale cards. Text grants no authority.
3. **The operator and agent can act concurrently.** Opening a card, watching and typing leave the browser unlocked, the turn running and Super Agent's takeover state unchanged. The operator can manually pause relevant agents. Shared input may interleave. Closing a view disconnects only the viewer.
4. A global page lists accessible registered browsers, names, sources, associated topics and active pages. Open one directly or add an external CDP connection manually without a topic. Limit discovery to authorized connections. Let the operator choose unbound pages. Never infer topic ownership from URL or timing.

## 2. One registration scope

The unit of control is a **browser connection plus BrowserContext**. Tabs are selectable views inside it. Multiple topics using the same login can refer to one context. Show that the context is shared and other tabs in it are visible. Use separate contexts or instances when isolation matters.

| Source | Integration | Lifetime |
| --- | --- | --- |
| Remote browser tool | After Playwright opens a session, the wrapper registers its actual context. Assign separate session names for different topics in one directory, preserving explicit names | Revoke or refresh on close, idle eviction or reconnection |
| Web agent driver | Register the active browser and persistent default context over the authenticated session. Several sessions on an account may share it | Update on account or node changes and browser replacement. Reusing a tab leaves the scope unchanged |
| Manual | The operator selects a configured connection or adds one through a protected CDP management action and chooses a context | Disconnect from the global page. The external tool owns its process |

Proposed sequence and fields follow.

1. The operator configures an alias, route, endpoint and credential reference. The tool sends the alias, context reference, session binding key and generation. Allow an explicit default context. The gateway identifies topic and source through the local session, remote bridge or ACP binding. Reject caller-supplied arbitrary topics, endpoints, secrets and forwarding targets.
2. Check connection grants and context existence. Register idempotently by binding key. A second topic adds a reference. Removing one leaves the others intact. Revoke old input before switching. A stale close cannot remove a newer binding. Reconfirm ownership after browser restart.
3. Start streaming on view. Recheck context on tab switch and direct input only to the current valid page. Stop streaming on last viewer departure. Remove stale controls on loss and allow registration again. The tools still work with the plugin offline or disabled. Preserve the driver's existing CAPTCHA, account switching, retry and error handling.

The respective tool projects own their adapters. This repository supplies the contract, examples and simulated peers. Track real-tool verification separately and record missing external adapters explicitly.

## 3. Connections and data

| Route | Behavior |
| --- | --- |
| Direct | The Go plugin on the gateway connects to a configured reachable CDP service |
| Host forwarding | The operator selects a registered host. Forward on demand over the authenticated gateway host channel to a fixed target. Preserve host key checks, clean up on disconnect and reject arbitrary proxying |

Authorize the combination of connection, topic and user. Topic access alone grants no browser administration. Adding endpoints requires operator administration. Constrain endpoints, redirects and debugging WebSocket addresses to configured destinations. Resolve credentials server-side. Give the page short-lived view references. Keep raw CDP, arbitrary RPC execution and authentication headers out of the page. Audit connection and transfer outcomes without recording input, clipboard, frames or secret-bearing URLs.

Use CDP capture and input with controlled streams to the Webview. Verify frame delivery, background-tab input and touch coordinates on actual browsers first. Remap after viewport changes. Drop outdated frames under load and never replay clicks or typing on reconnect. Explain missing capabilities and preserve independent access through the original tool.

## 4. First release checks

- Open separate sessions in one project from two topics and verify isolation. Share a default context across two web sessions, switch tabs and revoke one binding while the other keeps working.
- Exercise the address bar, back, forward, reload, tab creation, switching and close, mouse, keyboard, wheel, mobile touch, scaling, full screen and saving screenshots. Hit the same target after resizing.
- Require deliberate clipboard copy and paste. Upload selected files and deliver downloads as attachments. Validate origin, size, name and integrity. Reject arbitrary host paths. Clean temporary data on cancellation, excess size or interruption.
- Test both routes with stale cards, wrong origins, account switches, restarts, concurrent input, revocation and plugin exit. Instance creation, start, stop, deletion, cookie management and developer tools are out of scope.
