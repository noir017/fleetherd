package app

import (
	"testing"

	sdk "github.com/noir017/fleetherd/sdk/go"
)

func TestClassifyWatchState(t *testing.T) {
	one := 1
	zero := 0

	cases := []struct {
		name string
		res  sdk.ReadTopicMessagesResult
		want string
	}{
		{
			name: "busy turn is running",
			res:  sdk.ReadTopicMessagesResult{Busy: true, Messages: []sdk.TopicMessageItem{{ID: 1, Role: "assistant", Text: "Done."}}},
			want: "running",
		},
		{
			name: "background tasks keep topic running",
			res:  sdk.ReadTopicMessagesResult{Busy: false, BackgroundTasks: &one, Messages: []sdk.TopicMessageItem{{ID: 1, Role: "assistant", Text: "Done."}}},
			want: "running",
		},
		{
			name: "waiting for human is running",
			res:  sdk.ReadTopicMessagesResult{WaitingForHuman: true},
			want: "running",
		},
		{
			name: "failed latest turn is failed",
			res: sdk.ReadTopicMessagesResult{
				LatestTurn: &sdk.TopicLatestTurnSummary{TurnSeq: 1, Outcome: "failed", Detail: "exit 1"},
			},
			want: "failed",
		},
		{
			name: "intermediate progress reply does not count as completed",
			res: sdk.ReadTopicMessagesResult{
				BackgroundTasks: &zero,
				LatestTurn:      &sdk.TopicLatestTurnSummary{TurnSeq: 1, Outcome: "done"},
				Messages:        []sdk.TopicMessageItem{{ID: 2, Role: "assistant", Text: "正在排查日志，稍等我确认一下。"}},
			},
			want: "in_progress",
		},
		{
			name: "english intermediate reply does not count as completed",
			res: sdk.ReadTopicMessagesResult{
				LatestTurn: &sdk.TopicLatestTurnSummary{TurnSeq: 1, Outcome: "done"},
				Messages:   []sdk.TopicMessageItem{{ID: 3, Role: "assistant", Text: "Working on the patch now, will report back soon."}},
			},
			want: "in_progress",
		},
		{
			name: "final completion report counts as completed",
			res: sdk.ReadTopicMessagesResult{
				BackgroundTasks: &zero,
				LatestTurn:      &sdk.TopicLatestTurnSummary{TurnSeq: 2, Outcome: "done"},
				Messages:        []sdk.TopicMessageItem{{ID: 4, Role: "assistant", Text: "已修复登录重试逻辑并通过单元测试。"}},
			},
			want: "completed",
		},
		{
			name: "no new assistant message is idle",
			res: sdk.ReadTopicMessagesResult{
				Messages: []sdk.TopicMessageItem{{ID: 5, Role: "user", Text: "follow up"}},
			},
			want: "idle",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, _ := classifyWatchState(tc.res)
			if got != tc.want {
				t.Fatalf("classifyWatchState() = %q, want %q", got, tc.want)
			}
		})
	}
}
