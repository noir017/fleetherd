package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func sha256HexForTest(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func TestBuildSafeCardKeyCompliance(t *testing.T) {
	re := regexp.MustCompile(`^[a-zA-Z0-9._:/-]{1,128}$`)
	inputs := []struct {
		prefix string
		raw    string
	}{
		{"iter-report", "iter-1|waiting|d=1,w=2"},
		{"iter-report", strings.Repeat("x", 200)},
		{"iter-completed", "iter-clean-123"},
		{"iter-report", "中文 key with spaces & symbols!"},
	}
	for _, tc := range inputs {
		got := buildSafeCardKey(tc.prefix, tc.raw)
		if !re.MatchString(got) {
			t.Fatalf("buildSafeCardKey(%q, %q) = %q violates CARD_KEY_RE", tc.prefix, tc.raw, got)
		}
		if len("op-"+got) > 128 {
			t.Fatalf("op-%s exceeds 128 chars (%d)", got, len("op-"+got))
		}
		if got2 := buildSafeCardKey(tc.prefix, tc.raw); got != got2 {
			t.Fatalf("buildSafeCardKey not deterministic: %q != %q", got, got2)
		}
	}
}

func TestGrantsGetResolvesLandingCommandsAndUnknownHash(t *testing.T) {
	ctx := context.Background()
	a, st := newD2cTestApp(t)
	seedD2cIteration(t, st, "iter-cmd-grant", "Command Grant Iter")

	prepJSON, _ := json.Marshal([]string{"npm ci"})
	checkJSON, _ := json.Marshal([]string{"go test ./...", "npm run lint"})
	postJSON, _ := json.Marshal([]string{"git status --short"})
	if _, err := st.UpsertLandingConfig(ctx, store.LandingConfig{
		IterationID:         "iter-cmd-grant",
		PrepareCommandsJSON: string(prepJSON),
		CheckCommandsJSON:   string(checkJSON),
		PostCommandsJSON:    string(postJSON),
	}); err != nil {
		t.Fatalf("UpsertLandingConfig: %v", err)
	}

	unknownHash := "deadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567"
	a.setService(d2cScopeListerKey, d2cScopeGrantsLister(func(_ context.Context, p gatewayplugin.ListScopeGrantsParams) (gatewayplugin.ListScopeGrantsResult, error) {
		return gatewayplugin.ListScopeGrantsResult{
			Grants: []gatewayplugin.ScopeGrant{
				{
					GrantID:    "grant-cmd-1",
					ScopeID:    p.ScopeID,
					Host:       "local",
					Roots:      []string{"/repo"},
					Agents:     []string{"codex"},
					Purposes:   []string{"worker"},
					ApprovedBy: "human",
					CommandHashes: gatewayplugin.ScopeGrantCommandHashes{
						Prepare: []string{sha256HexForTest("npm ci")},
						Check:   []string{sha256HexForTest("go test ./..."), unknownHash},
						Post:    []string{sha256HexForTest("git status --short")},
					},
				},
			},
		}, nil
	}))

	res, err := a.handleUIIterationGrantsGet(ctx, humanViewReq("ui.iteration.grants.get", map[string]any{
		"iterationId": "iter-cmd-grant",
	}))
	if err != nil {
		t.Fatalf("grants.get: %v", err)
	}
	grants := res.(map[string]any)["scopeGrants"].([]uiScopeGrantView)
	if len(grants) != 1 {
		t.Fatalf("expected 1 grant, got %d", len(grants))
	}
	cmds := grants[0].Commands
	if len(cmds.Prepare) != 1 || cmds.Prepare[0] != "npm ci" {
		t.Fatalf("unexpected prepare commands: %+v", cmds.Prepare)
	}
	if len(cmds.Check) != 2 || cmds.Check[0] != "go test ./..." || cmds.Check[1] != "hash:deadbeef" {
		t.Fatalf("unexpected check commands: %+v", cmds.Check)
	}
	if len(cmds.Post) != 1 || cmds.Post[0] != "git status --short" {
		t.Fatalf("unexpected post commands: %+v", cmds.Post)
	}
}

func TestUISyncLocaleAndTopicTitleLocalization(t *testing.T) {
	ctx := context.Background()
	a, _ := newD2cTestApp(t)

	if _, err := a.handleViewSync(ctx, humanViewReq("ui.sync", map[string]any{"locale": "zh-CN"})); err != nil {
		t.Fatalf("ui.sync zh-CN: %v", err)
	}
	if got := a.UILocale(); got != "zh-CN" {
		t.Fatalf("UILocale = %q, want zh-CN", got)
	}
	if title := a.formatPrimaryTopicTitle("我的迭代"); title != "迭代：我的迭代" {
		t.Fatalf("zh title = %q", title)
	}

	if _, err := a.handleViewSync(ctx, humanViewReq("ui.sync", map[string]any{"locale": "en-US"})); err != nil {
		t.Fatalf("ui.sync en-US: %v", err)
	}
	if got := a.UILocale(); got != "en" {
		t.Fatalf("UILocale = %q, want en", got)
	}
	if title := a.formatPrimaryTopicTitle("My Iter"); title != "Iteration: My Iter" {
		t.Fatalf("en title = %q", title)
	}
}
