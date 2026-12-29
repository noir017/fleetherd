package app

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/verification"
)

type d2bFakeWSFile struct {
	data []byte
	dir  bool
}

type d2bFakeWS struct {
	files     map[string]d2bFakeWSFile // key: host + "|" + root + "|" + rel
	dirs      map[string][]gatewayplugin.WorkspaceDirEntry
	gitOutput map[string]string // key: subcommand + "|" + strings.Join(args, " ")
	opened    map[string]struct{ host, root string }
}

func newD2bFakeWS() *d2bFakeWS {
	return &d2bFakeWS{
		files:     make(map[string]d2bFakeWSFile),
		dirs:      make(map[string][]gatewayplugin.WorkspaceDirEntry),
		gitOutput: make(map[string]string),
		opened:    make(map[string]struct{ host, root string }),
	}
}

func (f *d2bFakeWS) putFile(host, root, rel string, content []byte) string {
	f.files[host+"|"+root+"|"+rel] = d2bFakeWSFile{data: content}
	sum := sha256.Sum256(content)
	return hex.EncodeToString(sum[:])
}

func (f *d2bFakeWS) putDir(host, root, rel string, entries []gatewayplugin.WorkspaceDirEntry) {
	f.files[host+"|"+root+"|"+rel] = d2bFakeWSFile{dir: true}
	f.dirs[host+"|"+root+"|"+rel] = entries
}

func (f *d2bFakeWS) Open(_ context.Context, p gatewayplugin.WorkspaceOpenParams) (gatewayplugin.WorkspaceOpenResult, error) {
	ref := "ws-" + p.Host + "-" + p.Root
	f.opened[ref] = struct{ host, root string }{host: p.Host, root: p.Root}
	return gatewayplugin.WorkspaceOpenResult{WorkspaceRef: ref, Host: p.Host, Root: p.Root}, nil
}

func (f *d2bFakeWS) Close(_ context.Context, _ gatewayplugin.WorkspaceCloseParams) (gatewayplugin.WorkspaceCloseResult, error) {
	return gatewayplugin.WorkspaceCloseResult{Closed: true}, nil
}

func (f *d2bFakeWS) Stat(_ context.Context, p gatewayplugin.WorkspaceStatParams) (gatewayplugin.WorkspaceStatResult, error) {
	o, ok := f.opened[p.WorkspaceRef]
	if !ok {
		return gatewayplugin.WorkspaceStatResult{}, errors.New("unknown workspace ref")
	}
	entry, exists := f.files[o.host+"|"+o.root+"|"+p.Path]
	if !exists {
		return gatewayplugin.WorkspaceStatResult{Exists: false}, nil
	}
	isDir := entry.dir
	sz := int64(len(entry.data))
	var hash string
	if !isDir && p.IncludeSHA256 {
		sum := sha256.Sum256(entry.data)
		hash = hex.EncodeToString(sum[:])
	}
	return gatewayplugin.WorkspaceStatResult{
		Exists: true,
		Dir:    &isDir,
		Size:   &sz,
		SHA256: hash,
	}, nil
}

func (f *d2bFakeWS) ListDir(_ context.Context, p gatewayplugin.WorkspaceListDirParams) (gatewayplugin.WorkspaceListDirResult, error) {
	o, ok := f.opened[p.WorkspaceRef]
	if !ok {
		return gatewayplugin.WorkspaceListDirResult{}, errors.New("unknown workspace ref")
	}
	return gatewayplugin.WorkspaceListDirResult{
		Entries: f.dirs[o.host+"|"+o.root+"|"+p.Path],
	}, nil
}

func (f *d2bFakeWS) ReadFile(_ context.Context, p gatewayplugin.WorkspaceReadFileParams) (gatewayplugin.WorkspaceReadFileResult, error) {
	o, ok := f.opened[p.WorkspaceRef]
	if !ok {
		return gatewayplugin.WorkspaceReadFileResult{}, errors.New("unknown workspace ref")
	}
	entry, exists := f.files[o.host+"|"+o.root+"|"+p.Path]
	if !exists || entry.dir {
		return gatewayplugin.WorkspaceReadFileResult{}, errors.New("file not found")
	}
	slice := entry.data
	var offset int64
	if p.Offset != nil {
		offset = *p.Offset
		if offset >= int64(len(entry.data)) {
			slice = nil
		} else {
			slice = entry.data[offset:]
		}
	}
	if p.MaxBytes > 0 && len(slice) > p.MaxBytes {
		slice = slice[:p.MaxBytes]
	}
	sum := sha256.Sum256(slice)
	hash := hex.EncodeToString(sum[:])
	enc := p.Encoding
	if enc == "" {
		enc = "utf8"
	}
	content := string(slice)
	if enc == "base64" {
		content = base64.StdEncoding.EncodeToString(slice)
	}
	return gatewayplugin.WorkspaceReadFileResult{
		Content:   content,
		Encoding:  enc,
		Size:      int64(len(slice)),
		Offset:    offset,
		TotalSize: int64(len(entry.data)),
		EOF:       offset+int64(len(slice)) >= int64(len(entry.data)),
		SHA256:    hash,
	}, nil
}

func (f *d2bFakeWS) Git(_ context.Context, p gatewayplugin.WorkspaceGitParams) (gatewayplugin.WorkspaceGitResult, error) {
	key := strings.Join(p.Args, " ")
	out, ok := f.gitOutput[key]
	if !ok {
		return gatewayplugin.WorkspaceGitResult{Stdout: "diff --git a/a.go b/a.go\n+hello\n"}, nil
	}
	return gatewayplugin.WorkspaceGitResult{Stdout: out}, nil
}

func mustSetTaskStatus(t *testing.T, st *store.Store, iterID, taskID string, next domain.TaskStatus, eventID string) {
	t.Helper()
	ctx := context.Background()
	cur, err := st.GetTask(ctx, iterID, taskID)
	if err != nil {
		t.Fatalf("GetTask %s: %v", taskID, err)
	}
	if _, err := st.UpdateTaskStatus(ctx, iterID, taskID, cur.Version, next, "", eventID, "system:test"); err != nil {
		t.Fatalf("UpdateTaskStatus %s -> %s: %v", taskID, next, err)
	}
}

func TestD2bOutcomesClassificationStaleAndSummary(t *testing.T) {
	a, reg := newTestViewApp(t)
	ctx := context.Background()
	st, err := a.Store()
	if err != nil {
		t.Fatalf("Store: %v", err)
	}

	_, err = st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-d2b",
		Title:            "Outcomes Iteration",
		Direction:        "Verify outcomes view",
		Status:           domain.IterationRunning,
		MaxConcurrency:   2,
		VerificationMode: domain.VerifyOnDemand,
	}, "ev-d2b-iter", "human:owner")
	if err != nil {
		t.Fatalf("CreateIteration: %v", err)
	}

	// 1. T-PENDING: pending_accept with passed verification (must NOT count as accepted/done!)
	if _, _, err := st.CreateTask(ctx, domain.Task{
		ID:          "T-PENDING",
		IterationID: "iter-d2b",
		Title:       "Write report",
		Status:      domain.TaskPendingAccept,
		Source:      domain.SourceManual,
		Kind:        domain.TaskKindComplete,
	}, "ev-t-pending", "human:owner"); err != nil {
		t.Fatalf("CreateTask T-PENDING: %v", err)
	}
	artPending, err := st.InsertArtifact(ctx, store.TaskArtifact{
		RefID:         "art_pending_1",
		IterationID:   "iter-d2b",
		TaskID:        "T-PENDING",
		AttemptNo:     1,
		Kind:          store.ArtifactKindFile,
		Title:         "report.md",
		Host:          "local",
		WorkspaceRoot: "/repo",
		RelPath:       "docs/report.md",
		Digest:        "sha256-pending-1",
		SizeBytes:     240,
		Status:        store.ArtifactStatusVerified,
	})
	if err != nil {
		t.Fatalf("InsertArtifact: %v", err)
	}
	_, snapJSON, snapHash := verification.BuildArtifactSnapshot([]store.TaskArtifact{artPending})
	if _, _, err := st.CreateVerificationRun(ctx, store.VerificationRun{
		IterationID:          "iter-d2b",
		TaskID:               "T-PENDING",
		VerificationNo:       1,
		AttemptNo:            1,
		PolicyMode:           domain.VerifyAll,
		DecisionSource:       "policy",
		Outcome:              store.VerificationPassed,
		ArtifactSnapshotJSON: snapJSON,
		ArtifactManifestHash: snapHash,
		VerdictSummary:       "All checks passed",
		EvidenceJSON:         `[{"kind":"command","command":"go test ./...","exitCode":0,"summary":"12 tests passed"}]`,
		FindingsJSON:         `[]`,
	}, "ev-v-pending", "system:test"); err != nil {
		t.Fatalf("CreateVerificationRun: %v", err)
	}
	mustSetTaskStatus(t, st, "iter-d2b", "T-PENDING", domain.TaskPendingAccept, "ev-pa-pending")

	// 2. T-WAIVED: pending_accept with waived verification (must separate waived from undelivered!)
	if _, _, err := st.CreateTask(ctx, domain.Task{
		ID:          "T-WAIVED",
		IterationID: "iter-d2b",
		Title:       "Quick copy tweak",
		Status:      domain.TaskPendingAccept,
		Source:      domain.SourceManual,
		Kind:        domain.TaskKindComplete,
	}, "ev-t-waived", "human:owner"); err != nil {
		t.Fatalf("CreateTask T-WAIVED: %v", err)
	}
	artWaived, err := st.InsertArtifact(ctx, store.TaskArtifact{
		RefID:         "art_waived_1",
		IterationID:   "iter-d2b",
		TaskID:        "T-WAIVED",
		AttemptNo:     1,
		Kind:          store.ArtifactKindLink,
		Title:         "Preview URL",
		LinkURL:       "https://example.com/preview",
		Digest:        "sha256-waived-1",
		Status:        store.ArtifactStatusVerified,
	})
	if err != nil {
		t.Fatalf("InsertArtifact waived: %v", err)
	}
	_, wSnapJSON, wSnapHash := verification.BuildArtifactSnapshot([]store.TaskArtifact{artWaived})
	if _, _, err := st.CreateVerificationRun(ctx, store.VerificationRun{
		IterationID:          "iter-d2b",
		TaskID:               "T-WAIVED",
		VerificationNo:       1,
		AttemptNo:            1,
		PolicyMode:           domain.VerifyOnDemand,
		DecisionSource:       "human_override",
		DecisionReason:       "Low-risk copy edit",
		Outcome:              store.VerificationWaived,
		ArtifactSnapshotJSON: wSnapJSON,
		ArtifactManifestHash: wSnapHash,
	}, "ev-v-waived", "system:test"); err != nil {
		t.Fatalf("CreateVerificationRun waived: %v", err)
	}

	// 3. T-STALE: verification passed on old manifest hash, then artifact changed!
	if _, _, err := st.CreateTask(ctx, domain.Task{
		ID:          "T-STALE",
		IterationID: "iter-d2b",
		Title:       "Modified after review",
		Status:      domain.TaskPendingAccept,
		Source:      domain.SourceManual,
		Kind:        domain.TaskKindComplete,
	}, "ev-t-stale", "human:owner"); err != nil {
		t.Fatalf("CreateTask T-STALE: %v", err)
	}
	if _, err := st.InsertArtifact(ctx, store.TaskArtifact{
		RefID:         "art_stale_1",
		IterationID:   "iter-d2b",
		TaskID:        "T-STALE",
		AttemptNo:     1,
		Kind:          store.ArtifactKindFile,
		Title:         "main.go",
		Host:          "local",
		WorkspaceRoot: "/repo",
		RelPath:       "main.go",
		Digest:        "sha256-new-digest",
		SizeBytes:     512,
		Status:        store.ArtifactStatusVerified,
	}); err != nil {
		t.Fatalf("InsertArtifact stale: %v", err)
	}
	if _, _, err := st.CreateVerificationRun(ctx, store.VerificationRun{
		IterationID:          "iter-d2b",
		TaskID:               "T-STALE",
		VerificationNo:       1,
		AttemptNo:            1,
		PolicyMode:           domain.VerifyAll,
		DecisionSource:       "policy",
		Outcome:              store.VerificationPassed,
		ArtifactSnapshotJSON: `[]`,
		ArtifactManifestHash: "old-manifest-hash-mismatch",
		VerdictSummary:       "Passed on v1",
		EvidenceJSON:         `[{"kind":"artifact_check","artifactRef":"art_stale_1","summary":"checked v1"}]`,
		FindingsJSON:         `[]`,
	}, "ev-v-stale", "system:test"); err != nil {
		t.Fatalf("CreateVerificationRun stale: %v", err)
	}
	mustSetTaskStatus(t, st, "iter-d2b", "T-STALE", domain.TaskPendingAccept, "ev-pa-stale")

	// 4. T-UNDELIVERED: queued task with no artifacts (must be undelivered, not waived!)
	if _, _, err := st.CreateTask(ctx, domain.Task{
		ID:          "T-UNDELIVERED",
		IterationID: "iter-d2b",
		Title:       "Not started yet",
		Status:      domain.TaskQueued,
		Source:      domain.SourceManual,
		Kind:        domain.TaskKindComplete,
	}, "ev-t-undeliv", "human:owner"); err != nil {
		t.Fatalf("CreateTask T-UNDELIVERED: %v", err)
	}

	// 5. T-ACCEPTED: accepted code task with landing run
	if _, _, err := st.CreateTask(ctx, domain.Task{
		ID:          "T-ACCEPTED",
		IterationID: "iter-d2b",
		Title:       "Landed feature",
		Status:      domain.TaskAccepted,
		Source:      domain.SourceManual,
		Kind:        domain.TaskKindComplete,
	}, "ev-t-acc", "human:owner"); err != nil {
		t.Fatalf("CreateTask T-ACCEPTED: %v", err)
	}
	if _, err := st.CreateLandingRun(ctx, store.LandingRun{
		ID:           "land-1",
		IterationID:  "iter-d2b",
		TaskID:       "T-ACCEPTED",
		AttemptNo:    1,
		RepoKey:      "local:/repo:main",
		Host:         "local",
		RepoRoot:     "/repo",
		TargetRef:    "main",
		TaskBranch:   "iter/iter-d2b/T-ACCEPTED/a1",
		LandedCommit: "abc1234567890",
		State:        store.LandingStateLanded,
	}); err != nil {
		t.Fatalf("InsertLandingRun: %v", err)
	}

	// Save C7b completion summary
	if _, _, err := st.SaveCompletionSummaryAndComplete(ctx, store.CompletionSummaryRecord{
		IterationID:       "iter-d2b",
		StopReason:        "queue_drained",
		SucceededCount:    1,
		WaitingHumanCount: 3,
		TotalTasks:        5,
		TotalTokens:       12345,
		ManagerTokens:     2000,
		WorkerTokens:      8000,
		ReviewerTokens:    2345,
		SummaryText:       "1 task accepted, 3 waiting for your decision.",
	}, "ev-summary-1"); err != nil {
		t.Fatalf("SaveCompletionSummaryAndComplete: %v", err)
	}

	out := mustCallViewJSON(t, reg, "ui.iteration.outcomes", map[string]any{"iterationId": "iter-d2b"})
	counts := out["counts"].(map[string]any)
	if int(counts["acceptedCount"].(float64)) != 1 {
		t.Fatalf("expected acceptedCount=1 (pending_accept must not count as done), got %v", counts["acceptedCount"])
	}
	if int(counts["pendingAcceptCount"].(float64)) != 3 {
		t.Fatalf("expected pendingAcceptCount=3, got %v", counts["pendingAcceptCount"])
	}
	if int(counts["waivedCount"].(float64)) != 1 {
		t.Fatalf("expected waivedCount=1, got %v", counts["waivedCount"])
	}
	if int(counts["undeliveredCount"].(float64)) != 1 {
		t.Fatalf("expected undeliveredCount=1, got %v", counts["undeliveredCount"])
	}
	if int(counts["staleCount"].(float64)) != 1 {
		t.Fatalf("expected staleCount=1, got %v", counts["staleCount"])
	}

	// Completion summary is exposed
	sum := out["completionSummary"].(map[string]any)
	if sum["summaryText"] != "1 task accepted, 3 waiting for your decision." {
		t.Fatalf("unexpected completionSummary: %#v", sum)
	}

	// Batch acceptable must include T-PENDING and T-WAIVED, but NOT T-STALE!
	batch := out["batchAcceptable"].([]any)
	if len(batch) != 2 {
		t.Fatalf("expected 2 batchAcceptable items (excluding stale T-STALE), got %d: %#v", len(batch), batch)
	}

	// Check T-STALE has verification.stale == true and acceptance.canAccept == false
	tasks := out["tasks"].([]any)
	foundStale := false
	foundWaived := false
	foundUndelivered := false
	for _, raw := range tasks {
		tm := raw.(map[string]any)
		switch tm["taskId"] {
		case "T-STALE":
			foundStale = true
			ver := tm["verification"].(map[string]any)
			acc := tm["acceptance"].(map[string]any)
			if ver["stale"] != true {
				t.Fatalf("T-STALE verification.stale should be true")
			}
			if acc["canAccept"] != false {
				t.Fatalf("T-STALE acceptance.canAccept should be false when stale")
			}
		case "T-WAIVED":
			foundWaived = true
			ver := tm["verification"].(map[string]any)
			if ver["state"] != "waived" {
				t.Fatalf("T-WAIVED verification.state should be waived, got %v", ver["state"])
			}
		case "T-UNDELIVERED":
			foundUndelivered = true
			ver := tm["verification"].(map[string]any)
			if tm["deliveryState"] != "undelivered" || ver["state"] != "none" {
				t.Fatalf("T-UNDELIVERED should be undelivered/none, got %v/%v", tm["deliveryState"], ver["state"])
			}
		}
	}
	if !foundStale || !foundWaived || !foundUndelivered {
		t.Fatalf("missing expected tasks in outcomes list")
	}
}

func TestD2bPreviewRemoteAndStreamStaleRejection(t *testing.T) {
	a, reg := newTestViewApp(t)
	ws := newD2bFakeWS()
	a.mu.Lock()
	a.ws = ws
	a.mu.Unlock()

	ctx := context.Background()
	st, _ := a.Store()
	_, _ = st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-stream",
		Title:            "Stream Iteration",
		Direction:        "Test preview & download",
		Status:           domain.IterationRunning,
		VerificationMode: domain.VerifyAll,
	}, "ev-s-iter", "human:owner")
	_, _, _ = st.CreateTask(ctx, domain.Task{
		ID:          "T-1",
		IterationID: "iter-stream",
		Title:       "Deliver files",
		Status:      domain.TaskPendingAccept,
		Source:      domain.SourceManual,
		Kind:        domain.TaskKindComplete,
	}, "ev-s-task", "human:owner")

	mdBytes := []byte("# Hello\n<script>alert(1)</script>\n")
	mdHash := ws.putFile("remote-box", "/srv/work", "notes.md", mdBytes)
	artRemote, err := st.InsertArtifact(ctx, store.TaskArtifact{
		RefID:         "art_remote_md",
		IterationID:   "iter-stream",
		TaskID:        "T-1",
		AttemptNo:     1,
		Kind:          store.ArtifactKindFile,
		Title:         "notes.md",
		Host:          "remote-box",
		WorkspaceRoot: "/srv/work",
		RelPath:       "notes.md",
		Digest:        mdHash,
		SizeBytes:     int64(len(mdBytes)),
		Status:        store.ArtifactStatusVerified,
	})
	if err != nil {
		t.Fatalf("InsertArtifact remote: %v", err)
	}

	// SVG must be previewed as text, NEVER as image
	svgBytes := []byte(`<svg onload="alert(1)"></svg>`)
	svgHash := ws.putFile("local", "/repo", "diagram.svg", svgBytes)
	_, _ = st.InsertArtifact(ctx, store.TaskArtifact{
		RefID:         "art_svg",
		IterationID:   "iter-stream",
		TaskID:        "T-1",
		AttemptNo:     1,
		Kind:          store.ArtifactKindFile,
		Host:          "local",
		WorkspaceRoot: "/repo",
		RelPath:       "diagram.svg",
		Digest:        svgHash,
		SizeBytes:     int64(len(svgBytes)),
		Status:        store.ArtifactStatusVerified,
	})

	// Directory artifact
	ws.putDir("local", "/repo", "out", []gatewayplugin.WorkspaceDirEntry{
		{Name: "summary.txt", Dir: false},
	})
	ws.putFile("local", "/repo", "out/summary.txt", []byte("dir file content"))
	_, _ = st.InsertArtifact(ctx, store.TaskArtifact{
		RefID:         "art_dir",
		IterationID:   "iter-stream",
		TaskID:        "T-1",
		AttemptNo:     1,
		Kind:          store.ArtifactKindDirectory,
		Host:          "local",
		WorkspaceRoot: "/repo",
		RelPath:       "out",
		Digest:        "dir-digest",
		FileCount:     1,
		Status:        store.ArtifactStatusVerified,
	})

	// 1. Remote Markdown preview succeeds
	prev := mustCallViewJSON(t, reg, "ui.iteration.outcomes.preview", map[string]any{
		"iterationId": "iter-stream",
		"refId":       artRemote.RefID,
	})
	if prev["previewKind"] != "markdown" || prev["host"] != "remote-box" || prev["stale"] != false {
		t.Fatalf("unexpected remote preview: %#v", prev)
	}

	// 2. SVG preview is classified as text (untrusted script safety)
	prevSVG := mustCallViewJSON(t, reg, "ui.iteration.outcomes.preview", map[string]any{
		"iterationId": "iter-stream",
		"refId":       "art_svg",
	})
	if prevSVG["previewKind"] != "text" {
		t.Fatalf("expected SVG previewKind=text, got %v", prevSVG["previewKind"])
	}

	// 3. Directory listing + nested file preview + path escape refusal
	prevDir := mustCallViewJSON(t, reg, "ui.iteration.outcomes.preview", map[string]any{
		"iterationId": "iter-stream",
		"refId":       "art_dir",
	})
	if prevDir["previewKind"] != "directory" || len(prevDir["entries"].([]any)) != 1 {
		t.Fatalf("unexpected dir preview: %#v", prevDir)
	}
	prevNested := mustCallViewJSON(t, reg, "ui.iteration.outcomes.preview", map[string]any{
		"iterationId": "iter-stream",
		"refId":       "art_dir",
		"subPath":     "summary.txt",
	})
	if prevNested["content"] != "dir file content" {
		t.Fatalf("unexpected nested file preview: %#v", prevNested)
	}
	rawEscape, _ := json.Marshal(map[string]any{
		"iterationId": "iter-stream",
		"refId":       "art_dir",
		"subPath":     "../secret.txt",
	})
	if _, err := callView(t, reg, gatewayplugin.ViewCallRequest{
		Instance: "inst-d2b",
		View:     IterationsViewID,
		Method:   "ui.iteration.outcomes.preview",
		Params:   rawEscape,
		Context:  humanViewCtx(),
	}); err == nil {
		t.Fatalf("expected path escape in subPath to be rejected")
	}

	// 4. views.stream fresh download succeeds
	streamHandler := reg.Handlers()[gatewayplugin.MethodViewsStream]
	if streamHandler == nil {
		t.Fatalf("views.stream handler not registered")
	}
	callStream := func(params map[string]any, actor string) (any, error) {
		pb, _ := json.Marshal(params)
		reqRaw, _ := json.Marshal(gatewayplugin.ViewStreamRequest{
			Instance: "inst-d2b",
			View:     IterationsViewID,
			StreamID: "stream-1",
			Purpose:  "artifact-download",
			Mode:     "download",
			Channel:  "chan-1",
			Params:   pb,
			Context: gatewayplugin.ViewContext{
				Actor:    actor,
				Operator: "owner",
				View:     IterationsViewID,
			},
		})
		return streamHandler(ctx, reqRaw)
	}

	res, err := callStream(map[string]any{
		"iterationId":    "iter-stream",
		"refId":          artRemote.RefID,
		"expectedDigest": mdHash,
	}, "operator")
	if err != nil {
		t.Fatalf("expected fresh download to succeed, got %v", err)
	}
	sr := res.(gatewayplugin.ViewStreamResponse)
	if !sr.OK || sr.Filename != "notes.md" {
		t.Fatalf("unexpected stream response: %#v", sr)
	}

	// 5. Non-human actor rejected
	if _, err := callStream(map[string]any{
		"iterationId": "iter-stream",
		"refId":       artRemote.RefID,
	}, "agent"); err == nil {
		t.Fatalf("expected non-human stream request to be rejected")
	}

	// 6. Expired download (wrong expectedDigest) rejected!
	if _, err := callStream(map[string]any{
		"iterationId":    "iter-stream",
		"refId":          artRemote.RefID,
		"expectedDigest": "old-expired-digest",
	}, "operator"); err == nil || !strings.Contains(err.Error(), "artifact_stale") {
		t.Fatalf("expected expired digest download to be rejected with artifact_stale, got %v", err)
	}

	// 7. File modified on disk after delivery -> download rejected as stale!
	ws.putFile("remote-box", "/srv/work", "notes.md", []byte("tampered content"))
	if _, err := callStream(map[string]any{
		"iterationId":    "iter-stream",
		"refId":          artRemote.RefID,
		"expectedDigest": mdHash,
	}, "operator"); err == nil || !strings.Contains(err.Error(), "artifact_stale") {
		t.Fatalf("expected modified file download to be rejected with artifact_stale, got %v", err)
	}
}

func TestD2bBatchAcceptAndDiff(t *testing.T) {
	a, reg := newTestViewApp(t)
	ws := newD2bFakeWS()
	ws.gitOutput["diff --no-color base111..head222"] = "diff --git a/foo.go b/foo.go\n+func ok() {}\n"
	a.mu.Lock()
	a.ws = ws
	a.mu.Unlock()

	ctx := context.Background()
	st, _ := a.Store()
	_, _ = st.CreateIteration(ctx, domain.Iteration{
		ID:               "iter-batch",
		Title:            "Batch Iteration",
		Direction:        "Batch accept test",
		Status:           domain.IterationRunning,
		VerificationMode: domain.VerifyAll,
	}, "ev-b-iter", "human:owner")

	for _, tid := range []string{"T-A", "T-B"} {
		_, _, _ = st.CreateTask(ctx, domain.Task{
			ID:          tid,
			IterationID: "iter-batch",
			Title:       "Task " + tid,
			Status:      domain.TaskPendingAccept,
			Source:      domain.SourceManual,
			Kind:        domain.TaskKindComplete,
		}, "ev-b-"+tid, "human:owner")
		_, snapJSON, snapHash := verification.BuildArtifactSnapshot(nil)
		_, _, _ = st.CreateVerificationRun(ctx, store.VerificationRun{
			IterationID:          "iter-batch",
			TaskID:               tid,
			VerificationNo:       1,
			AttemptNo:            1,
			PolicyMode:           domain.VerifyAll,
			DecisionSource:       "policy",
			Outcome:              store.VerificationPassed,
			ArtifactSnapshotJSON: snapJSON,
			ArtifactManifestHash: snapHash,
			VerdictSummary:       "Passed",
			EvidenceJSON:         `[{"kind":"command","command":"true","exitCode":0,"summary":"ok"}]`,
			FindingsJSON:         `[]`,
		}, "ev-bv-"+tid, "system:test")
		mustSetTaskStatus(t, st, "iter-batch", tid, domain.TaskPendingAccept, "ev-bpa-"+tid)
	}

	// Add git record + landing failure on T-A to test diff endpoint
	_, _ = st.UpsertTaskGitRecord(ctx, store.TaskGitRecord{
		ID:               "gr-1",
		IterationID:      "iter-batch",
		TaskID:           "T-A",
		AttemptNo:        1,
		Host:             "local",
		RepoRoot:         "/repo",
		Branch:           "iter/iter-batch/T-A/a1",
		TargetRef:        "main",
		BaseCommit:       "base111",
		HeadCommit:       "head222",
		ChangedFilesJSON: `["foo.go"]`,
	})
	_, _ = st.CreateLandingRun(ctx, store.LandingRun{
		ID:                "lr-fail-1",
		IterationID:       "iter-batch",
		TaskID:            "T-A",
		AttemptNo:         1,
		RepoKey:           "local:/repo:main",
		Host:              "local",
		RepoRoot:          "/repo",
		TargetRef:         "main",
		TaskBranch:        "iter/iter-batch/T-A/a1",
		State:             store.LandingStateFailedCheck,
		FailedCommand:     "go test ./...",
		FailureOutput:     "FAIL pkg/foo",
		FailureReason:     "check failed",
		ConflictFilesJSON: `[]`,
	})

	diffOut := mustCallViewJSON(t, reg, "ui.iteration.outcomes.diff", map[string]any{
		"iterationId": "iter-batch",
		"taskId":      "T-A",
	})
	if !strings.Contains(diffOut["diff"].(string), "+func ok() {}") || diffOut["failedCommand"] != "go test ./..." {
		t.Fatalf("unexpected diff response: %#v", diffOut)
	}

	// Batch accept both T-A and T-B
	batchRes := mustCallViewJSON(t, reg, "ui.iteration.outcomes.accept-batch", map[string]any{
		"iterationId": "iter-batch",
		"items": []map[string]any{
			{"taskId": "T-A"},
			{"taskId": "T-B"},
		},
		"reason": "Batch looks good",
	})
	if int(batchRes["acceptedCount"].(float64)) != 2 || int(batchRes["failedCount"].(float64)) != 0 {
		t.Fatalf("expected 2 accepted / 0 failed, got %#v", batchRes)
	}
}

func TestD2bChunkedStreamIntegrityAndLimit(t *testing.T) {
	ws := newD2bFakeWS()
	// 700 KiB payload (> 512 KiB single-frame limit, requires multiple 256 KiB read chunks).
	payload := make([]byte, 700*1024)
	for i := range payload {
		payload[i] = byte((i*17 + 3) & 0xff)
	}
	digest := ws.putFile("remote-box", "/srv/work", "bundle.bin", payload)
	opened, err := ws.Open(context.Background(), gatewayplugin.WorkspaceOpenParams{Host: "remote-box", Root: "/srv/work"})
	if err != nil {
		t.Fatalf("open: %v", err)
	}

	// 1. Clean multi-chunk stream succeeds and reproduces exact SHA-256.
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()
	writerConn := gatewayplugin.NewViewStreamConn(c1, d2bStreamChunkBytes)
	readerConn := gatewayplugin.NewViewStreamConn(c2, d2bStreamChunkBytes)

	readDone := make(chan string, 1)
	go func() {
		h := sha256.New()
		for {
			frame, rerr := readerConn.ReadFrame()
			if errors.Is(rerr, io.EOF) {
				break
			}
			if rerr != nil {
				readDone <- "err:" + rerr.Error()
				return
			}
			_, _ = h.Write(frame)
		}
		readDone <- hex.EncodeToString(h.Sum(nil))
	}()

	if err := streamArtifactChunks(
		context.Background(), ws, opened.WorkspaceRef, "remote-box", "bundle.bin",
		int64(len(payload)), digest, false, 0, writerConn,
	); err != nil {
		t.Fatalf("streamArtifactChunks: %v", err)
	}
	_ = writerConn.Close()
	if got := <-readDone; got != digest {
		t.Fatalf("streamed sha256 mismatch: got %s want %s", got, digest)
	}

	// 2. Mid-stream modification triggers integrity failure with clear message.
	mutated := append([]byte(nil), payload...)
	mutated[len(mutated)-1] ^= 0xff
	ws.putFile("remote-box", "/srv/work", "bundle.bin", mutated)
	p1, p2 := net.Pipe()
	defer p1.Close()
	defer p2.Close()
	go func() { _, _ = io.Copy(io.Discard, p2) }()
	err = streamArtifactChunks(
		context.Background(), ws, opened.WorkspaceRef, "remote-box", "bundle.bin",
		int64(len(payload)), digest, false, 0, gatewayplugin.NewViewStreamConn(p1, d2bStreamChunkBytes),
	)
	if err == nil || !strings.Contains(err.Error(), "sha256 mismatch") {
		t.Fatalf("expected mid-stream sha256 mismatch error, got %v", err)
	}
}
