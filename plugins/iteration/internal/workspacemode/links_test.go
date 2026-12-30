package workspacemode

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/artifacts"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/workspaceclient"
)

// tree is what is in a directory: every path with its mode and content, or where it leads.
func tree(t *testing.T, dir string) map[string]string {
	t.Helper()
	out := map[string]string{}
	if err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		st, err := os.Lstat(p)
		if err != nil {
			return err
		}
		body := st.Mode().String()
		switch {
		case st.Mode()&os.ModeSymlink != 0:
			to, _ := os.Readlink(p)
			body += " -> " + to
		case !st.IsDir():
			raw, _ := os.ReadFile(p)
			body += " " + string(raw)
		}
		out[p] = body
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return out
}

func symlink(t *testing.T, to, at string) {
	t.Helper()
	if err := os.Symlink(to, at); err != nil {
		t.Fatal(err)
	}
}

// What an agent links to stays the person's: it is not deleted, moved or written over with the agent's directory.
func TestLinksLeadNowhereWhenAnIsolatedDirGoes(t *testing.T) {
	big := bytes.Repeat([]byte("b"), workspaceclient.MaxFileBytes+1)
	for name, swap := range map[string]func(fx *isoFixture, dir, theirs string){
		"links in it": func(fx *isoFixture, dir, theirs string) {
			symlink(fx.t, theirs, filepath.Join(dir, "data"))
			symlink(fx.t, filepath.Join(theirs, "big.bin"), filepath.Join(dir, "big"))
			symlink(fx.t, "/nowhere", filepath.Join(dir, "dangling"))
			symlink(fx.t, ".", filepath.Join(dir, "loop"))
		},
		"a directory of it swapped for a link": func(fx *isoFixture, dir, theirs string) {
			fx.write(dir, "tmp/x", []byte("x"))
			if err := os.RemoveAll(filepath.Join(dir, "tmp")); err != nil {
				fx.t.Fatal(err)
			}
			symlink(fx.t, theirs, filepath.Join(dir, "tmp"))
		},
	} {
		t.Run(name, func(t *testing.T) {
			fx := newIsoFixture(t)
			dir, theirs := fx.prepare(1, "").Workspace.WorkDirAbs, filepath.Join(fx.base, "theirs")
			fx.write(theirs, "a.txt", []byte("the person's"))
			fx.write(theirs, "big.bin", big)
			fx.write(dir, "out/a.txt", []byte("done"))
			fx.register(dir, store.ArtifactKindFile, "out/a.txt")
			swap(fx, dir, theirs)
			before := tree(t, theirs)
			if err := fx.clean(1); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Lstat(dir); !os.IsNotExist(err) {
				t.Fatalf("the directory is left: %v", err)
			}
			if after := tree(t, theirs); !maps.Equal(before, after) {
				t.Fatalf("the person's files changed:\n%v\n%v", before, after)
			}
		})
	}
}

// A directory handed in with a link that later leads to the person's files is not what was handed in; they stay where
// they are, large ones too. So they do when the place where it is kept is swapped for a link to them.
func TestKeepingFollowsNoLinkOutOfTheTask(t *testing.T) {
	big := bytes.Repeat([]byte("b"), workspaceclient.MaxFileBytes+1)
	for name, swap := range map[string]func(fx *isoFixture, dir, theirs string){
		"what was handed in": func(fx *isoFixture, dir, theirs string) {
			symlink(fx.t, theirs, filepath.Join(dir, "out/more"))
		},
		"all of the directory": func(fx *isoFixture, dir, theirs string) {
			if err := os.RemoveAll(dir); err != nil {
				fx.t.Fatal(err)
			}
			symlink(fx.t, theirs, dir)
		},
		"where it is kept": func(fx *isoFixture, _, theirs string) {
			symlink(fx.t, theirs, filepath.Join(fx.base, ".fleetherd-iter/preserved"))
		},
	} {
		t.Run(name, func(t *testing.T) {
			fx := newIsoFixture(t)
			dir, theirs := fx.prepare(1, "").Workspace.WorkDirAbs, filepath.Join(fx.base, "theirs")
			fx.write(theirs, "out/big.bin", big)
			fx.write(theirs, "out/a.txt", []byte("the person's"))
			fx.write(dir, "out/a.txt", []byte("done"))
			fx.register(dir, store.ArtifactKindDirectory, "out")
			swap(fx, dir, theirs)
			before := tree(t, theirs)
			err := fx.clean(1)
			if err == nil || name != "where it is kept" && !errors.Is(err, ErrDeliverableTampered) {
				t.Fatalf("kept all the same: %v", err)
			}
			if after := tree(t, theirs); !maps.Equal(before, after) {
				t.Fatalf("the person's files changed:\n%d\n%d", len(before), len(after))
			}
		})
	}
}

// What a link in the task's own directory leads to is kept under its name as well, however large, and is what was handed in.
func TestLinksWithinTheTaskAreKept(t *testing.T) {
	fx := newIsoFixture(t)
	dir := fx.prepare(1, "").Workspace.WorkDirAbs
	fx.write(dir, "run/3/model.bin", bytes.Repeat([]byte("m"), workspaceclient.MaxFileBytes+1))
	fx.write(dir, "run/3/note.txt", []byte("note"))
	fx.write(dir, "out/a.txt", []byte("a"))
	symlink(t, "../run/3", filepath.Join(dir, "out/latest"))
	symlink(t, "latest/model.bin", filepath.Join(dir, "out/best.bin"))
	symlink(t, "..", filepath.Join(dir, "out/up"))
	a := fx.register(dir, store.ArtifactKindDirectory, "out")
	if err := fx.clean(1); err != nil {
		t.Fatal(err)
	}
	v, err := fx.arts.Verify(context.Background(), artifacts.VerifyInput{IterationID: "it", RefID: a.RefID})
	if err != nil || v.Status != store.ArtifactStatusVerified {
		t.Fatalf("%s (%s) %v", v.Status, v.Reason, err)
	}
	kept, err := filepath.Glob(filepath.Join(fx.base, ".fleetherd-iter/preserved/it/T1/a1/*/out"))
	if err != nil || len(kept) != 1 {
		t.Fatal(kept, err)
	}
	for _, f := range []string{"a.txt", "best.bin", "latest/model.bin", "latest/note.txt"} {
		if st, err := os.Lstat(filepath.Join(kept[0], f)); err != nil || !st.Mode().IsRegular() {
			t.Errorf("%s: %v %v", f, st, err)
		}
	}
}

// An attempt goes on in the directory of the one before, not in what a link in its place leads to.
func TestNextAttemptDoesNotWorkBehindALink(t *testing.T) {
	fx := newIsoFixture(t)
	dir, theirs := fx.prepare(1, "").Workspace.WorkDirAbs, filepath.Join(fx.base, "theirs")
	fx.write(theirs, "a.txt", []byte("the person's"))
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	symlink(t, theirs, dir)
	next := fx.prepare(2, "")
	if real, err := filepath.EvalSymlinks(next.Workspace.WorkDirAbs); err != nil || next.Reused || real == theirs || filepath.Base(real) != "a2" {
		t.Fatalf("works in %s (%s), reused %v, %v", next.Workspace.WorkDirAbs, real, next.Reused, err)
	}
}

// A project with links that lead out of it can be worked in: they are left out of the comparison, not refused.
func TestSharedSnapshotLeavesLinksOut(t *testing.T) {
	base, out := t.TempDir(), t.TempDir()
	for _, f := range []string{filepath.Join(base, "a.txt"), filepath.Join(out, "b.txt")} {
		if err := os.WriteFile(f, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	symlink(t, out, filepath.Join(base, "data"))
	symlink(t, filepath.Join(out, "b.txt"), filepath.Join(base, "b"))
	symlink(t, ".", filepath.Join(base, "loop"))
	snap, err := CaptureDirectorySnapshot(context.Background(), newLocalFileOpsClient(), "local", base, "", 1)
	if err != nil || len(snap.Files) != 1 || snap.Files[0].RelPath != "a.txt" {
		t.Fatalf("%+v %v", snap.Files, err)
	}
}
