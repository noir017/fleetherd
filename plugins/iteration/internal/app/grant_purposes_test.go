package app

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/rework"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// TestStartupGrantCoversAllPluginPurposes verifies that every session/grant purpose used
// anywhere in the iteration plugin is included in domain.StartupGrantPurposes(true, true),
// preventing ungranted purposes from popping unexpected confirmation cards at runtime.
func TestStartupGrantCoversAllPluginPurposes(t *testing.T) {
	granted := make(map[string]bool)
	for _, p := range domain.StartupGrantPurposes(true, true) {
		granted[p] = true
	}

	canonical := map[string]string{
		"domain.PurposeWork":                       domain.PurposeWork,
		"domain.PurposeReview":                     domain.PurposeReview,
		"domain.PurposeManager":                    domain.PurposeManager,
		"store.DefaultRetroPurpose":                store.DefaultRetroPurpose,
		"rework.DefaultManagerPurpose":             rework.DefaultManagerPurpose,
		"store.DefaultManagerConfig.Purpose":       store.DefaultManagerConfig("iter-x").Purpose,
		"store.DefaultRetrospectiveConfig.Purpose": store.DefaultRetrospectiveConfig("iter-x").Purpose,
	}
	for name, val := range canonical {
		if !granted[val] {
			t.Errorf("%s = %q is NOT covered by domain.StartupGrantPurposes(true, true) = %v",
				name, val, domain.StartupGrantPurposes(true, true))
		}
	}

	// Static scan across plugins/iteration/internal/**/*.go (non-test files) for Purpose: "..." literals.
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	internalDir := filepath.Dir(filepath.Dir(thisFile))
	purposeLitRe := regexp.MustCompile(`\bPurpose:\s*"([^"]+)"`)

	err := filepath.WalkDir(internalDir, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil || d.IsDir() {
			return walkErr
		}
		if !strings.HasSuffix(p, ".go") || strings.HasSuffix(p, "_test.go") {
			return nil
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		for _, m := range purposeLitRe.FindAllStringSubmatch(string(raw), -1) {
			val := m[1]
			if !granted[val] {
				rel, _ := filepath.Rel(internalDir, p)
				t.Errorf("%s uses Purpose: %q which is NOT in domain.StartupGrantPurposes(true, true) = %v",
					rel, val, domain.StartupGrantPurposes(true, true))
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk internal dir: %v", err)
	}
}
