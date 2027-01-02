package app

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"time"

	sdk "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/super-agent/internal/store"
)

// noticeRelayWait is how long the main agent has to tell the user of a notice before it is posted as it stands.
const noticeRelayWait = 5 * time.Minute

// noticeInternalLine matches a line that gives a field meant for the plugin and not for a person.
var noticeInternalLine = regexp.MustCompile(`(?i)^\s*[-*]?\s*(状态指纹|去重键|state\s*fingerprint|alert\s*key)\s*[:：=]`)

// cleanNotice makes what an agent passed as a JSON argument fit to be read: a doubly escaped line break is a line
// break, and the fields used to tell notices apart are left out.
func cleanNotice(text string) string {
	text = strings.ReplaceAll(strings.ReplaceAll(text, `\r\n`, "\n"), `\n`, "\n")
	lines := strings.Split(text, "\n")
	kept := lines[:0]
	for _, l := range lines {
		if !noticeInternalLine.MatchString(l) {
			kept = append(kept, l)
		}
	}
	return strings.TrimSpace(strings.Join(kept, "\n"))
}

// noticeText is a notice as the user gets it when it is posted as it stands.
func noticeText(text string, urgent bool) sdk.LocalizedText {
	if urgent {
		return sdk.Localized("[Urgent] "+text, map[string]string{"zh-CN": "[紧急] " + text})
	}
	return sdk.Localized("[Important] "+text, map[string]string{"zh-CN": "[重要] " + text})
}

func topicLinkMarkdown(title, topicID string) string {
	return fmt.Sprintf("[%s](%s)", title, deriveTopicLink(topicID))
}

// tellRule closes what is handed to the main agent: the user reads its reply, not the message it answers.
const tellRule = "Only your reply reaches the user. Tell them in their own language, in two or three plain sentences: " +
	"what happened, why, and what you need from them, if anything. Leave out internal fields, IDs and status codes, and call things by their titles."

// doneLine is what the main topic shows of a report the main agent is given in full.
func doneLine(title, topic string, ok bool) *sdk.LocalizedText {
	link := topicLinkMarkdown(title, topic)
	line := sdk.Localized("↳ Task completed: "+link, map[string]string{"zh-CN": "↳ " + link + " 做完了"})
	if !ok {
		line = sdk.Localized("↳ Task failed: "+link, map[string]string{"zh-CN": "↳ " + link + " 没做成"})
	}
	return &line
}

// relayNotice hands a notice to the main agent, which tells the user in its own words and can be answered about it.
// It returns false when the notice has to be posted as it stands.
func (a *App) relayNotice(ctx context.Context, st *store.Store, p *sdk.Plugin, primaryID, text, title string, batch *store.DutyTopic, alreadyPosted bool) bool {
	got, err := p.GetTopic(ctx, sdk.GetTopicParams{TopicID: primaryID})
	if err != nil || (got.Topic.ControlStatus != "" && got.Topic.ControlStatus != sdk.TopicControlStatusActive) {
		return false
	}
	relay := store.NoticeRelay{ID: a.nextOpID("notice-relay"), Text: text, Title: title, CreatedAt: time.Now().UnixMilli()}
	if !alreadyPosted {
		if err := st.SaveNoticeRelay(ctx, relay); err != nil {
			a.logf("save notice relay failed: %v", err)
			return false
		}
	}
	prompt := "A notice for the user:\n\n" + text + "\n\n"
	display := sdk.Localized("↳ A notice has come in", map[string]string{"zh-CN": "↳ 有一件事要告诉你"})
	source := ""
	if batch != nil {
		source = batch.TopicID
		link := topicLinkMarkdown(batch.Title, batch.TopicID)
		display = sdk.Localized("↳ "+link+" has something to report", map[string]string{"zh-CN": "↳ " + link + " 交来一件事"})
		prompt += "The duty session found it; read its topic if you need more.\n\n"
	}
	if alreadyPosted {
		prompt += "It was urgent, so they have been sent the text above already; explain it.\n\n"
	}
	_, err = p.DeliverTopicMessage(ctx, sdk.DeliverTopicMessageParams{
		OperationID:   relay.ID,
		TopicID:       primaryID,
		Text:          prompt + tellRule,
		Display:       &display,
		Source:        "super-agent:duty",
		SourceTopicID: source,
	})
	if err != nil {
		a.logf("hand notice to the main agent failed: %v", err)
		if !alreadyPosted {
			_, _ = st.TakeNoticeRelay(ctx, relay.ID)
		}
		return false
	}
	if !alreadyPosted {
		a.armNoticeRelay(relay, a.noticeWait)
	}
	return true
}

func (a *App) armNoticeRelay(r store.NoticeRelay, wait time.Duration) {
	go func() {
		timer := time.NewTimer(wait)
		defer timer.Stop()
		select {
		case <-a.stopCh:
		case <-timer.C:
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			a.postRelayedNotice(ctx, r)
		}
	}()
}

// postRelayedNotice gives the user a notice the main agent did not tell them of.
func (a *App) postRelayedNotice(ctx context.Context, r store.NoticeRelay) {
	st, err := a.requireStore()
	p := a.currentPlugin()
	if err != nil || p == nil {
		return
	}
	if taken, err := st.TakeNoticeRelay(ctx, r.ID); err != nil || !taken {
		return
	}
	shown := noticeText(r.Text, false)
	if _, err := p.DeliverTopicMessage(ctx, sdk.DeliverTopicMessageParams{
		OperationID:   a.nextOpID("notice-post"),
		TopicID:       a.primaryTopicID(),
		LocalizedText: &shown,
		Source:        "super-agent:duty:important",
		NoticeOnly:    true,
		NotifyTitle:   firstNonEmpty(r.Title, "Super Agent"),
	}); err != nil {
		a.logf("post notice failed, trying again later: %v", err)
		if serr := st.SaveNoticeRelay(ctx, r); serr == nil {
			a.armNoticeRelay(r, a.noticeWait)
		}
	}
}

// settleNoticeRelays follows a turn of the main agent: one that answered has told the user of what was handed over
// before it began; after one that did not, those notices are posted as they stand.
func (a *App) settleNoticeRelays(ctx context.Context, turn sdk.TopicTurnRecord) {
	st, err := a.requireStore()
	if err != nil {
		return
	}
	relays, err := st.ListNoticeRelays(ctx)
	if err != nil {
		a.logf("list notice relays failed: %v", err)
		return
	}
	told := turn.Status == sdk.TopicTurnStatusDone && strings.TrimSpace(turn.Reply) != ""
	for _, r := range relays {
		if turn.StartedAt < r.CreatedAt {
			continue
		}
		if told {
			_, _ = st.TakeNoticeRelay(ctx, r.ID)
		} else {
			a.postRelayedNotice(ctx, r)
		}
	}
}

// resumeNoticeRelays waits on, after a start, for the notices handed over before it.
func (a *App) resumeNoticeRelays(ctx context.Context) {
	st, err := a.requireStore()
	if err != nil {
		return
	}
	relays, err := st.ListNoticeRelays(ctx)
	if err != nil {
		a.logf("list notice relays failed: %v", err)
		return
	}
	for _, r := range relays {
		a.armNoticeRelay(r, a.noticeWait)
	}
}
