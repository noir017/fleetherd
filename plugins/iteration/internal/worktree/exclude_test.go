package worktree

import (
	"os"
	"path/filepath"
	"testing"
)

// Only the files that lie in there are made read-only: nothing a link leads to, in there or in the way.
func TestReadOnlyFollowsNoLink(t *testing.T) {
	for name, tc := range map[string]struct {
		make func(work, theirs string) error
		own  bool
	}{
		"links in there": {own: true, make: func(work, theirs string) error {
			in := filepath.Join(work, StagedInputsRel, "T1")
			if err := os.MkdirAll(in, 0o755); err != nil {
				return err
			}
			if err := os.WriteFile(filepath.Join(in, "f"), nil, 0o644); err != nil {
				return err
			}
			if err := os.Symlink(filepath.Join(theirs, "a"), filepath.Join(in, "a")); err != nil {
				return err
			}
			return os.Symlink(theirs, filepath.Join(in, "d"))
		}},
		"a link in its place": {make: func(work, theirs string) error {
			if err := os.MkdirAll(filepath.Dir(filepath.Join(work, StagedInputsRel)), 0o755); err != nil {
				return err
			}
			return os.Symlink(theirs, filepath.Join(work, StagedInputsRel))
		}},
		"a link on the way": {make: func(work, theirs string) error {
			if err := os.MkdirAll(filepath.Join(theirs, filepath.Base(StagedInputsRel)), 0o755); err != nil {
				return err
			}
			if err := os.Rename(filepath.Join(theirs, "a"), filepath.Join(theirs, filepath.Base(StagedInputsRel), "a")); err != nil {
				return err
			}
			return os.Symlink(theirs, filepath.Join(work, filepath.Dir(StagedInputsRel)))
		}},
	} {
		for _, inside := range []bool{true, false} {
			work := t.TempDir()
			theirs := filepath.Join(work, "theirs")
			if !inside {
				theirs = t.TempDir()
			}
			if err := os.MkdirAll(theirs, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(theirs, "a"), []byte("x"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := tc.make(work, theirs); err != nil {
				t.Fatal(err)
			}
			MakeLocalTreeReadOnly(work, StagedInputsRel)
			_ = filepath.Walk(theirs, func(p string, st os.FileInfo, err error) error {
				if want := os.FileMode(0o644); err != nil || !st.IsDir() && st.Mode().Perm() != want || st.IsDir() && st.Mode().Perm() != 0o755 {
					t.Errorf("%s (inside %v): %s is %v now, %v", name, inside, p, st.Mode(), err)
				}
				return nil
			})
			if st, err := os.Stat(filepath.Join(work, StagedInputsRel, "T1/f")); tc.own && (err != nil || st.Mode().Perm() != 0o444) {
				t.Errorf("%s: what was staged is not read-only: %v", name, err)
			}
		}
	}
}
