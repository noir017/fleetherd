package engine

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func TestReReviewIncludesReviewerRejectionNoNewCommitsAndReply(t *testing.T) {
	r := newRig(t)
	var mu sync.Mutex
	workCalls := 0
	var reviewPrompts []string

	r.roles(
		func(_, cwd, _ string) (string, error) {
			mu.Lock()
			workCalls++
			n := workCalls
			mu.Unlock()
			if n == 1 {
				return "v1 reply: added initial file", commitFiles(cwd, "v1 commit", map[string]string{"doc.txt": "draft\n"})
			}
			// v2: make no commit at all and say so in reply.
			return "v2 reply: could not edit the stale docs", nil
		},
		func(topic, _, prompt string) (string, error) {
			mu.Lock()
			reviewPrompts = append(reviewPrompts, prompt)
			n := len(reviewPrompts)
			mu.Unlock()
			if n == 1 {
				r.toolVerdict(topic, "reject", "two stale docs were not deleted cleanly")
			} else {
				r.toolVerdict(topic, "pass", "verified")
			}
			return "reviewed", nil
		},
	)

	it := r.begin(func(c *store.Config) {
		c.Verification = "all"
		c.Acceptance = "auto"
		c.ReworkLimit = 3
	}, titled("clean up docs")...)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)

	mu.Lock()
	defer mu.Unlock()
	if len(reviewPrompts) != 2 {
		t.Fatalf("got %d review prompts, want 2", len(reviewPrompts))
	}
	v1Prompt, v2Prompt := reviewPrompts[0], reviewPrompts[1]

	// Version 1 gets executor's reply even with commits, and no prior-rejection / commit-delta section.
	if !strings.Contains(v1Prompt, "v1 reply: added initial file") {
		t.Fatalf("v1 review prompt missing executor reply:\n%s", v1Prompt)
	}
	if strings.Contains(v1Prompt, "sent back") || strings.Contains(v1Prompt, "since version") {
		t.Fatalf("v1 review prompt should not include prior-version history:\n%s", v1Prompt)
	}

	out1, err := r.st.Output(context.Background(), it.ID, "t1", 1)
	if err != nil {
		t.Fatal(err)
	}
	// Version 2 gets v1 rejection verbatim, no-new-commits fact, and v2 executor reply.
	if !strings.Contains(v2Prompt, "two stale docs were not deleted cleanly") {
		t.Fatalf("v2 review prompt missing v1 rejection reason:\n%s", v2Prompt)
	}
	if !strings.Contains(v2Prompt, "No new commits since version 1") || !strings.Contains(v2Prompt, short(out1.Manifest.Git.Head)) {
		t.Fatalf("v2 review prompt missing no-new-commits fact:\n%s", v2Prompt)
	}
	if !strings.Contains(v2Prompt, "v2 reply: could not edit the stale docs") {
		t.Fatalf("v2 review prompt missing v2 executor reply:\n%s", v2Prompt)
	}
}

func TestReReviewIncludesHumanRejectionAndNewCommits(t *testing.T) {
	r := newRig(t)
	var mu sync.Mutex
	workCalls := 0
	var reviewPrompts []string

	r.roles(
		func(_, cwd, _ string) (string, error) {
			mu.Lock()
			workCalls++
			n := workCalls
			mu.Unlock()
			if n == 1 {
				return "v1 reply: initial heading", commitFiles(cwd, "v1 commit", map[string]string{"guide.txt": "Intro\n"})
			}
			return "v2 reply: renamed heading to Overview", commitFiles(cwd, "v2 commit", map[string]string{"guide.txt": "Overview\n"})
		},
		func(topic, _, prompt string) (string, error) {
			mu.Lock()
			reviewPrompts = append(reviewPrompts, prompt)
			mu.Unlock()
			r.toolVerdict(topic, "pass", "looks good")
			return "reviewed", nil
		},
	)

	it := r.begin(func(c *store.Config) {
		c.Verification = "all"
		c.Acceptance = "all"
		c.ReworkLimit = 3
	}, titled("update guide")...)
	r.waitTask(it.ID, "t1", waitingFor(WaitHumanAccept))

	ctx := context.Background()
	if _, err := r.eng.Reject(ctx, person, DecideInput{
		Iteration: it.ID,
		Task:      "t1",
		OutputRev: 1,
		Reason:    "rename heading from Intro to Overview",
	}); err != nil {
		t.Fatal(err)
	}
	r.waitTask(it.ID, "t1", func(t store.Task) bool {
		return t.OutputRev == 2 && t.WaitReason == WaitHumanAccept
	})

	out1, err := r.st.Output(ctx, it.ID, "t1", 1)
	if err != nil {
		t.Fatal(err)
	}
	out2, err := r.st.Output(ctx, it.ID, "t1", 2)
	if err != nil {
		t.Fatal(err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(reviewPrompts) != 2 {
		t.Fatalf("got %d review prompts, want 2", len(reviewPrompts))
	}
	v2Prompt := reviewPrompts[1]
	if !strings.Contains(v2Prompt, "rename heading from Intro to Overview") || !strings.Contains(v2Prompt, "owner") {
		t.Fatalf("v2 review prompt missing human rejection reason/actor:\n%s", v2Prompt)
	}
	wantDelta := "New commits since version 1: from " + short(out1.Manifest.Git.Head) + " to " + short(out2.Manifest.Git.Head)
	if !strings.Contains(v2Prompt, wantDelta) {
		t.Fatalf("v2 review prompt missing commit delta %q:\n%s", wantDelta, v2Prompt)
	}
	if !strings.Contains(v2Prompt, "v2 reply: renamed heading to Overview") {
		t.Fatalf("v2 review prompt missing v2 executor reply:\n%s", v2Prompt)
	}
}

func TestReReviewIncludesTwoConsecutiveRejections(t *testing.T) {
	r := newRig(t)
	var mu sync.Mutex
	workCalls := 0
	var reviewPrompts []string

	r.roles(
		func(_, cwd, _ string) (string, error) {
			mu.Lock()
			workCalls++
			n := workCalls
			mu.Unlock()
			switch n {
			case 1:
				return "v1 reply", commitFiles(cwd, "v1", map[string]string{"f.txt": "v1\n"})
			case 2:
				return "v2 reply", commitFiles(cwd, "v2", map[string]string{"f.txt": "v2\n"})
			default:
				return "v3 reply", commitFiles(cwd, "v3", map[string]string{"f.txt": "v3\n"})
			}
		},
		func(topic, _, prompt string) (string, error) {
			mu.Lock()
			reviewPrompts = append(reviewPrompts, prompt)
			n := len(reviewPrompts)
			mu.Unlock()
			switch n {
			case 1:
				r.toolVerdict(topic, "reject", "first rejection: missing header")
			case 2:
				r.toolVerdict(topic, "reject", "second rejection: missing footer")
			default:
				r.toolVerdict(topic, "pass", "all good")
			}
			return "reviewed", nil
		},
	)

	it := r.begin(func(c *store.Config) {
		c.Verification = "all"
		c.Acceptance = "auto"
		c.ReworkLimit = 3
	}, titled("write file")...)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)

	mu.Lock()
	defer mu.Unlock()
	if len(reviewPrompts) != 3 {
		t.Fatalf("got %d review prompts, want 3", len(reviewPrompts))
	}
	v3Prompt := reviewPrompts[2]
	idx1 := strings.Index(v3Prompt, "first rejection: missing header")
	idx2 := strings.Index(v3Prompt, "second rejection: missing footer")
	if idx1 < 0 || idx2 < 0 || idx1 >= idx2 {
		t.Fatalf("v3 review prompt should contain both rejections in order:\n%s", v3Prompt)
	}
}

func TestReReviewNotesTaskSpecEditedMidway(t *testing.T) {
	r := newRig(t)
	var mu sync.Mutex
	workCalls := 0
	var reviewPrompts []string

	r.roles(
		func(_, cwd, _ string) (string, error) {
			mu.Lock()
			workCalls++
			n := workCalls
			mu.Unlock()
			if n == 1 {
				return "v1 reply", commitFiles(cwd, "v1", map[string]string{"spec.txt": "v1\n"})
			}
			return "v2 reply", commitFiles(cwd, "v2", map[string]string{"spec.txt": "v2\n"})
		},
		func(topic, _, prompt string) (string, error) {
			mu.Lock()
			reviewPrompts = append(reviewPrompts, prompt)
			mu.Unlock()
			r.toolVerdict(topic, "pass", "ok")
			return "reviewed", nil
		},
	)

	it := r.begin(func(c *store.Config) {
		c.Verification = "all"
		c.Acceptance = "all"
		c.ReworkLimit = 3
	}, TaskInput{Title: "spec task", Body: "original body", Criteria: "original criteria"})
	r.waitTask(it.ID, "t1", waitingFor(WaitHumanAccept))

	ctx := context.Background()
	newBody := "updated body after v1"
	newCriteria := "updated criteria after v1"
	if _, err := r.eng.EditTask(ctx, person, EditTaskInput{
		Iteration: it.ID,
		Task:      "t1",
		Body:      &newBody,
		Criteria:  &newCriteria,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := r.eng.Reject(ctx, person, DecideInput{
		Iteration: it.ID,
		Task:      "t1",
		OutputRev: 1,
		Reason:    "follow the updated criteria",
	}); err != nil {
		t.Fatal(err)
	}
	r.waitTask(it.ID, "t1", func(t store.Task) bool {
		return t.OutputRev == 2 && t.WaitReason == WaitHumanAccept
	})

	mu.Lock()
	defer mu.Unlock()
	if len(reviewPrompts) != 2 {
		t.Fatalf("got %d review prompts, want 2", len(reviewPrompts))
	}
	v2Prompt := reviewPrompts[1]
	if !strings.Contains(v2Prompt, "updated body after v1") || !strings.Contains(v2Prompt, "updated criteria after v1") {
		t.Fatalf("v2 review prompt missing updated task spec:\n%s", v2Prompt)
	}
	if !strings.Contains(v2Prompt, "follow the updated criteria") {
		t.Fatalf("v2 review prompt missing v1 rejection reason:\n%s", v2Prompt)
	}
	if !strings.Contains(v2Prompt, "task requirements changed since this version") {
		t.Fatalf("v2 review prompt should note task requirements changed since v1:\n%s", v2Prompt)
	}
}

func TestReReviewLongHistoryKeepsLatestRejectionAndPointsToEarlier(t *testing.T) {
	r := newRig(t)
	var mu sync.Mutex
	workCalls := 0
	var reviewPrompts []string

	v1Reason := "OLDER-V1-START " + strings.Repeat("a", 5000) + " OLDER-V1-END"
	v2Reason := "LATEST-V2-START " + strings.Repeat("b", 4500) + " LATEST-V2-END"

	var noteContent string
	r.roles(
		func(_, cwd, _ string) (string, error) {
			mu.Lock()
			workCalls++
			n := workCalls
			mu.Unlock()
			switch n {
			case 1:
				return "v1 reply", commitFiles(cwd, "v1", map[string]string{"long.txt": "1\n"})
			case 2:
				return "v2 reply", commitFiles(cwd, "v2", map[string]string{"long.txt": "2\n"})
			default:
				return "v3 reply", commitFiles(cwd, "v3", map[string]string{"long.txt": "3\n"})
			}
		},
		func(topic, _, prompt string) (string, error) {
			mu.Lock()
			reviewPrompts = append(reviewPrompts, prompt)
			n := len(reviewPrompts)
			mu.Unlock()
			switch n {
			case 1:
				r.toolVerdict(topic, "reject", v1Reason)
			case 2:
				r.toolVerdict(topic, "reject", v2Reason)
			default:
				matches, _ := filepath.Glob(filepath.Join(r.root, ".worktrees", "iter-*-notes", "t1-v3-rejections.md"))
				if len(matches) == 1 {
					if data, err := os.ReadFile(matches[0]); err == nil {
						mu.Lock()
						noteContent = string(data)
						mu.Unlock()
					}
				}
				r.toolVerdict(topic, "pass", "ok")
			}
			return "reviewed", nil
		},
	)

	it := r.begin(func(c *store.Config) {
		c.Verification = "all"
		c.Acceptance = "auto"
		c.ReworkLimit = 3
	}, titled("long history task")...)
	r.waitState(it.ID, store.StateCompleted, 20*time.Second)

	mu.Lock()
	defer mu.Unlock()
	if len(reviewPrompts) != 3 {
		t.Fatalf("got %d review prompts, want 3", len(reviewPrompts))
	}
	v3Prompt := reviewPrompts[2]

	// Latest rejection (v2) MUST be included verbatim and in full.
	if !strings.Contains(v3Prompt, v2Reason) {
		t.Fatalf("v3 review prompt truncated or dropped latest rejection (len=%d)", len(v3Prompt))
	}
	// Earlier rejection (v1) should be omitted inline, with a pointer to where to read it.
	if strings.Contains(v3Prompt, "OLDER-V1-START") {
		t.Fatalf("v3 review prompt should omit oversized earlier rejection inline")
	}
	if !strings.Contains(v3Prompt, "iterations view "+it.ID+" t1") {
		t.Fatalf("v3 review prompt missing lookup command for earlier rejections:\n%s", v3Prompt)
	}
	// The note file written on disk (while the iteration was running) should also be referenced.
	noteRel := notesRel(it.ID, "t1-v3-rejections.md")
	notePath := filepath.Join(r.root, noteRel)
	if !strings.Contains(v3Prompt, notePath) {
		t.Fatalf("v3 review prompt missing note file path %q:\n%s", notePath, v3Prompt)
	}
	if !strings.Contains(noteContent, v1Reason) || !strings.Contains(noteContent, v2Reason) {
		t.Fatalf("rejections note file missing full prior rejections (len=%d)", len(noteContent))
	}
}
