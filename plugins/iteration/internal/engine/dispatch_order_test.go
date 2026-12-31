package engine

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

func runOrder(t *testing.T, st *store.Store, iid string) []string {
	t.Helper()
	runs, err := st.IterationRuns(context.Background(), iid)
	if err != nil {
		t.Fatal(err)
	}
	var order []string
	for _, r := range runs {
		if r.Task == "" {
			continue
		}
		order = append(order, r.Task+":"+r.Role)
	}
	return order
}

func TestDispatchPrefersReviewOverNewWork(t *testing.T) {
	t.Run("concurrency 1 reviews each finished task before starting the next", func(t *testing.T) {
		r := newRig(t)
		r.roles(committer, func(topic, cwd, prompt string) (string, error) {
			r.toolVerdict(topic, "pass", "verified")
			return "passed", nil
		})
		it := r.begin(func(c *store.Config) {
			c.Concurrency = 1
			c.Verification = "all"
			c.Acceptance = "auto"
		}, titled("first task", "second task", "third task")...)
		r.waitState(it.ID, store.StateCompleted, 20*time.Second)

		want := []string{"t1:work", "t1:review", "t2:work", "t2:review", "t3:work", "t3:review"}
		if got := runOrder(t, r.st, it.ID); !slices.Equal(got, want) {
			t.Fatalf("dispatch order = %v, want %v", got, want)
		}
	})

	t.Run("single free slot dispatches later-positioned review ahead of earlier-positioned work", func(t *testing.T) {
		r := newRig(t)
		var iid string
		r.roles(func(topic, cwd, prompt string) (string, error) {
			out, err := committer(topic, cwd, prompt)
			if err != nil {
				return "", err
			}
			// While t3 (started first via higher priority) finishes work, drop its priority back to 0
			// so t3 (pos 3, review) competes at equal priority against t1 (pos 1, work) and t2 (pos 2, work).
			if strings.Contains(prompt, "third task") {
				p0 := 0
				if err := r.st.Tx(context.Background(), func(tx *store.Tx) error {
					return tx.UpdateTask(context.Background(), iid, "t3", store.TaskUpdate{Priority: &p0})
				}); err != nil {
					t.Errorf("reset t3 priority: %v", err)
				}
			}
			return out, nil
		}, func(topic, cwd, prompt string) (string, error) {
			r.toolVerdict(topic, "pass", "verified")
			return "passed", nil
		})

		tasks := titled("first task", "second task", "third task")
		tasks[2].Priority = 10
		it := r.begin(func(c *store.Config) {
			c.Concurrency = 1
			c.Verification = "all"
			c.Acceptance = "auto"
		}, tasks...)
		iid = it.ID
		r.waitState(it.ID, store.StateCompleted, 20*time.Second)

		want := []string{"t3:work", "t3:review", "t1:work", "t1:review", "t2:work", "t2:review"}
		if got := runOrder(t, r.st, it.ID); !slices.Equal(got, want) {
			t.Fatalf("dispatch order = %v, want %v", got, want)
		}
	})
}
