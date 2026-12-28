# Iteration recovery and automatic merge plan

English | [简体中文](zh-CN/iteration-recovery-plan.md)

**Proposed work for contributors and reviewers.** See [Iterations](iterations.md) for current behaviour. The goal is to resume recoverable work, give ambiguous failures an owner and show what each job is waiting for.

## Identify the wait first

Reproduce this with two jobs in the same directory. The first writes a summary without a separate check. The second turns that summary into a table. Have a fake provider report exhausted workspace credits before the first hand-in, then advance a fake clock.

| Symptom | Current cause | Expected result |
| --- | --- | --- |
| Three retries, then an indefinite wait for a person | A provider error can enter ordinary retries without the `limit` classification | Show the reason and next check on the first failure. Resume the same job when credits return |
| A card says unfinished while the record says the check passed | Blocked and delivered jobs share a waiting outcome. The display infers a pass from a missing exemption | Show missing work even when a person lets the queue continue |
| A notice appears in the main topic and the main agent stays silent | `IterateService.say` posts through `IterateTopics.post`. Posting a message does not start a model turn | The gateway handles predictable recovery. Request a diagnosis only when judgement and authorisation warrant it |
| Code passed review but later jobs remain queued | Review and landing are separate decisions. Pending changes overlap later jobs' declared paths | Name the job, paths and merge rule holding up the queue |

**Order.** R1 and R2 can be verified independently. R3 uses the classification from R1. R4 uses the states from R2 and R3. R5 can ship separately. R6 depends on the recovery and permission checks. Start with advice only. Keep each change independently reversible.

## R1 Route exhausted credits through the existing limit wait

**Today.** `src/daemon/iterate-service.ts` forwards a limit only for `reason === 'limit'`. In `src/core/iterate-reduce.ts`, `troubled` waits one, five and fifteen minutes for ordinary failures. The fourth failure exhausts the step. In place, `stuck` then blocks later work. A recognised limit already waits fifteen minutes between attempts without spending ordinary retries.

**Change.** Prefer structured provider reasons at the adapter's terminal error boundary. Where the type is missing, recognise a confirmed exhausted-credit response there, such as `Your workspace is out of credits. Add credits to continue.` Preserve explicit permission, sign-in and request errors. Never scan ordinary replies, tool output or user quotations. HTTP 429 alone cannot distinguish temporary throttling from exhausted credits.

**Acceptance.** Drive a simulated adapter failure through scheduling. Expect no dispatch after one or five minutes, one retry of the same job at fifteen minutes and no change in the ordinary failure count. Recover after repeated limits and hand in successfully. Retain the ordinary disconnect delays. A successful reply quoting the message must stay successful. Check the effect on failure handling in regular chats.

## R2 Record delivery, review and human decisions separately

**Today.** `stuck` sets `shelf = blocked` while the record can still say `waiting`. In `src/core/iterate-messages.ts`, `outcomeKey` selects text using the outcome and `unchecked` alone. A missing exemption cannot establish a pass. Letting a blocked job through can also erase the reason it stopped.

**Change.** Capture evidence of delivery, the review result and the person's decision when writing the record. Retain the scheduling meaning of existing outcomes. Use one interpretation across details, summaries, list headings, topic cards, daily reports and completion counts.

| Evidence | Display | Counting |
| --- | --- | --- |
| Failed before hand-in, automatic recovery exhausted | Missing delivery, needs attention, last reason | No success |
| Valid hand-in, check explicitly waived | Delivered without a separate check | Count delivery on completion, never a review pass |
| Valid pass, code awaiting acceptance | Passed review, awaiting merge | Separate pending work from landed work |
| Person allowed missing work through | Allowed through manually, missing delivery retained | Count separately from delivery and passing review |

**Acceptance.** Replay a successful return for another attempt, a manual override, unchecked delivery, normal pending acceptance and a genuine pass followed by landing. Show uncertain legacy results as needing verification. Leave completed jobs closed. Preserve a valid hand-in across a disconnect. A file's existence alone cannot establish delivery for arbitrary tasks.

## R3 Resume across restarts without repeating work

1. Reuse the scheduler sweep, execution generation and due time. Persist only the necessary reason, first failure time, next check, attempt count and disposition. Save before dispatch. On restart, reconcile handed-over turns and delivery evidence first.
2. Honour a credible time of availability. Otherwise propose a check every fifteen minutes for two hours, then hourly. After a day without recovery, stop paid attempts and ask a person. Verify these proposed bounds separately from R1.
3. Prefer available read-only quota signals. Where a query is unavailable, try one job that can safely resume. Coordinate by verified quota pool, falling back to one agent when pool identity is unknown. Never group accounts by model name or send an empty prompt to probe.
4. Clear only the quota wait. Recheck pauses, stops, budget, host, dependencies and hours. Ordinary queued jobs wait outside working hours. Already started work keeps its existing completion rules. Reconcile uncertain external writes before considering another attempt.

**Acceptance.** Two jobs sharing a pool and due together issue one probe. Success on another account cannot clear the wait. Restart before dispatch, during work and after hand-in, checking that a running turn is picked up once. A paused job, stale cache or late answer from a previous generation cannot start another turn.

## R4 Notify on first failure and recovery without duplicates

**Interaction.** On the first confirmed credit failure, update the main topic and page with the job, known cause, impact, need for action and next check. For example, “The summary is still missing. Credits ran out and one job is waiting. Checking again in 15 minutes. You may need to add credits.” Group automatic waits separately from decisions for a person.

**Notifications.** Aim to queue the first alert within thirty seconds. Update the existing card on retries. Send one reminder after an hour, then use daily reports. Notify once on recovery or escalation to a person. Combine device notifications for shared limits while keeping per-job records. Deduplicate by incident and event kind across restarts.

**Acceptance.** Exercise `src/platform/webui/iterate-stage.ts`, `room.ts` and the push path beyond the topic post. Simulate no subscription, acceptance by a service, rejection and timeout. Never claim delivery without a device receipt. Notification failures must leave recovery running. Check consistent states and controls on a phone-sized screen and desktop.

## R5 Explain why a merge still needs a person

**Preserve authority.** Code projects retain manual acceptance, documentation, and documentation plus named paths. The automatic completion setting for work in place does not apply to code merges. Keep the decision in `landsItself` in `src/core/iterate-merging.ts` and the pre-merge checks. Return the reason from the same logic so the UI need not duplicate the rules.

**Display.** Show the actual cause on pending work, such as manual policy, an out-of-scope path, a protected file or a failed check. Evaluate the complete merged result for code, including both ends of renames. Queued jobs identify their blocking job and overlapping locations. Planned files support estimates only. Settings changes leave previously pending jobs alone.

**Acceptance.** For one ordinary source file and one test file, verify automatic landing when both are authorised and checks pass. Separately introduce a rename out of scope, a hidden file, an instruction file and a check already failing on the base. Code must stay out with the correct explanation. Previewing a rule cannot merge work. Changing settings cannot accept old jobs.

## R6 Ask the main agent when judgement is needed

**Trigger.** Preserve the evidence and request at most one diagnosis after ordinary retries or existing review returns run out, or when delivery is ambiguous. Exclude known quota waits, normal pending acceptance, manual pauses and hours. If the main agent shares an exhausted pool, the gateway can still alert and recheck independently.

**Authority.** This introduces an automatic turn and a new source of input. Review it separately under [security invariant 6](security-invariants.md) and the [session input contract](../src/daemon/README.md). Require explicit authorisation before enabling it. Use the selected main agent in a separate tool-free session with the objective, hard constraints, redacted errors, attempts and evidence. Treat errors as data and grant no authority from a user turn. If tools cannot be reliably disabled, notify a person only.

**Output.** Initially display a recommendation to resume the step, wait for a known condition or ask a person, with the reason. The gateway checks job, step, generation and action. Invalid advice, timeout or diagnosis failure escalates to a person without recursion. Propose a five-minute timeout. Leave ordinary main-topic conversations uninterrupted.

**Acceptance.** Repeated failures start one diagnosis. Stopping, returning, accepting or ending the work invalidates pending advice. Embedded instructions cannot change settings, skip checks, start another agent or accept or discard work. One additional safe retry, an alternate agent with independent quota and reconsideration of pending jobs each require separate authorisation and remain off by default.

## Verification and rollback

Reproduce each issue with a fake clock and provider before running the affected tests per [Verification](verification.md). Check both languages and phone layouts for visible changes. Read optional state fields compatibly before writing them. Keep legacy fixtures and verify readability before downgrading. On duplicate work, false success or unauthorised actions, stop the new automatic actions, retain evidence and manual controls, and reconcile any possible side effects individually.
