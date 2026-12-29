package app

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/runprofile"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func init() {
	registerHousekeeping(reportCardsStep, func(ctx context.Context, a *App) error {
		mgr, err := a.RunProfileManager()
		if err == nil {
			err = mgr.CountLateUsage(ctx)
		}
		return errors.Join(err, a.postOwedReportCards(ctx))
	})
}

const reportCardsStep = "report-cards"

// announceStop tells the open pages and the person's topic that an iteration came to a stop.
func (a *App) announceStop(ctx context.Context, it domain.Iteration, summary runprofile.CompletionSummary, reason string) {
	// Under the key of the housekeeping, so that the two never post at the same time.
	a.background().do("house:"+reportCardsStep, func(ctx context.Context) {
		a.logSweepError(reportCardsStep, a.postOwedReportCards(ctx))
	})
	st, err := a.Store()
	if err != nil {
		return
	}
	latestSeq, _ := st.LatestEventSeq(ctx)
	_, _ = a.PublishUIEvent(ctx, "state.changed", map[string]any{
		"reason":      reason,
		"iterationId": it.ID,
		"stopReason":  summary.StopReason,
		"revision":    a.viewHub().Revision(),
		"latestSeq":   latestSeq,
	})
	if cm, cmErr := a.CollabManager(); cmErr == nil && cm != nil {
		_, _ = cm.EvaluateEvents(ctx, it.ID)
	}
}

// postOwedReportCards posts the card of every stop the person has not been told of. A card that could not be posted
// stays owed, and the next sweep comes back to it.
func (a *App) postOwedReportCards(ctx context.Context) error {
	p := a.Plugin()
	if p == nil || !p.HasCapability(gatewayplugin.CapabilityUiCards) {
		return nil
	}
	st, err := a.Store()
	if err != nil {
		return err
	}
	owed, err := st.ListOwedReportCards(ctx)
	if err != nil {
		return err
	}
	var failed []error
	for _, rec := range owed {
		it, err := st.GetIteration(ctx, rec.IterationID)
		if err == nil && it.Status == domain.IterationTerminated {
			continue
		}
		if err == nil {
			err = a.postReportCard(ctx, st, p.PostCard, it, rec)
		}
		if err != nil {
			failed = append(failed, fmt.Errorf("%s: %w", rec.IterationID, err))
		}
	}
	return errors.Join(failed...)
}

// reportMergedBack has the card put right that said that not everything was in the target branch.
func (a *App) reportMergedBack(ctx context.Context, iterationID string) {
	st, err := a.Store()
	if err != nil {
		return
	}
	a.logSweepError("report merged back "+iterationID, st.OweReportCardAgain(ctx, iterationID))
	a.background().do("house:"+reportCardsStep, func(ctx context.Context) {
		a.logSweepError(reportCardsStep, a.postOwedReportCards(ctx))
	})
}

type postCardFunc func(context.Context, gatewayplugin.PostCardParams) (gatewayplugin.PostCardResult, error)

func (a *App) postReportCard(ctx context.Context, st *store.Store, post postCardFunc, it domain.Iteration, rec store.CompletionSummaryRecord) error {
	params := a.reportCard(ctx, it, rec)
	params.TopicID = st.GetIterationMainTopicID(ctx, it.ID)
	err := errNoReportTopic
	if params.TopicID != "" {
		_, err = post(ctx, params)
	}
	// The last work session is only for an iteration whose main topic is gone: a gateway that is busy is asked again.
	var rpc *gatewayplugin.RPCError
	gone := errors.Is(err, errNoReportTopic) || errors.As(err, &rpc) && rpc.Code == gatewayplugin.ErrCodePermissionDenied
	if other := st.GetIterationLatestAttemptTopicID(ctx, it.ID); gone && other != "" && other != params.TopicID {
		params.TopicID = other
		_, err = post(ctx, params)
	}
	if err != nil {
		return err
	}
	return st.MarkReportCardSent(ctx, rec.ID)
}

var errNoReportTopic = errors.New("no topic to post the report in")

// reportCard is the card about one stop, in the language of the person's page. Its key is that of the stop, and the
// gateway updates an open card of the same key: posting it again after a crash does not make a second one. The operation
// is new every time, because the gateway answers a repeated one with the failure of the first.
func (a *App) reportCard(ctx context.Context, it domain.Iteration, rec store.CompletionSummaryRecord) gatewayplugin.PostCardParams {
	sum := *runprofile.DecodeSummary(rec)
	if st, err := a.Store(); err == nil {
		if held, err := st.HeldWork(ctx, it.ID); err == nil {
			_, now := runprofile.AsOfNow(rec, held[it.ID])
			sum = *now
		}
	}
	locale, completed := a.UILocale(), it.Status == domain.IterationCompleted
	say := func(en, zh string) string {
		if locale == "en" {
			return en
		}
		return zh
	}
	if locale == "en" {
		var profile runprofile.RunProfile
		if mgr, err := a.RunProfileManager(); err == nil {
			if got, pErr := mgr.GetProfile(ctx, it.ID); pErr == nil {
				profile = got
			}
		}
		sum.NextStep = runprofile.FormatNextStepLocale(sum, profile, locale)
		sum.SummaryText = runprofile.FormatSummaryTextLocale(sum, locale)
	}
	title := strings.TrimSpace(it.Title)
	if title == "" {
		title = it.ID
	}
	heading, tone := say("Iteration completed: ", "迭代已完成："), gatewayplugin.CardToneSuccess
	if !completed {
		heading, tone = say("Iteration update: ", "迭代阶段汇报："), gatewayplugin.CardToneInfo
		if sum.WaitingHumanCount > 0 || sum.BlockedCount > 0 || runprofile.StoppedForPerson(sum.StopReason) {
			tone = gatewayplugin.CardToneWarning
		}
	}
	if sum.FallbackBranch != "" {
		tone = gatewayplugin.CardToneWarning
	}
	rows := []gatewayplugin.CardRow{
		{Label: say("Progress", "进展"), Value: fmt.Sprintf(say("%d accepted / %d awaiting acceptance / %d blocked (%d total)", "已收 %d / 待收 %d / 受阻 %d（共 %d）"), sum.SucceededCount, sum.PendingAcceptCount, sum.BlockedCount, sum.TotalTasks)},
		{Label: say("Reason", "原因"), Value: runprofile.StopReasonLabelLocale(sum.StopReason, locale)},
		{Label: say("Usage", "用量"), Value: fmt.Sprintf("%d tokens", sum.Usage.TotalTokens)},
	}
	if sum.WaitingHumanCount > 0 {
		rows = append(rows, gatewayplugin.CardRow{Label: say("Needs you", "待你定"), Value: fmt.Sprintf(say("%d item(s)", "%d 项"), sum.WaitingHumanCount)})
	}
	if strings.TrimSpace(sum.NextStep) != "" {
		rows = append(rows, gatewayplugin.CardRow{Label: say("Next step", "下一步"), Value: sum.NextStep})
	}
	key := fmt.Sprintf("iter-report:%s:%d", it.ID, rec.ID)
	return gatewayplugin.PostCardParams{
		OperationID: fmt.Sprintf("op-%s:%d", key, time.Now().UnixNano()),
		CardKey:     key,
		Title:       clip(heading+title, 160),
		Body:        clip(sum.SummaryText, 3000),
		Tone:        tone,
		Rows:        rows,
	}
}

// clip keeps a text within what the gateway takes; it refuses the whole card for one that is too long.
func clip(s string, runes int) string {
	if r := []rune(s); len(r) > runes {
		return string(r[:runes-1]) + "…"
	}
	return s
}
