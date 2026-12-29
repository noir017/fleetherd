package app

import (
	"context"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/recovery"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// TestAllTopicAndWorkspaceExecCallsCarryGrantFields statically audits every non-test Go file
// under plugins/iteration/internal/ to ensure no OpenWorkSessionParams, SendTopicMessageParams,
// or WorkspaceExecParams struct literal omits GrantID (or ScopeID/Purpose for topic calls).
func TestAllTopicAndWorkspaceExecCallsCarryGrantFields(t *testing.T) {
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("failed to locate test file")
	}
	internalDir := filepath.Dir(filepath.Dir(thisFile))

	requiredByType := map[string][]string{
		"OpenWorkSessionParams":  {"GrantID", "ScopeID", "Purpose"},
		"SendTopicMessageParams": {"GrantID", "ScopeID", "Purpose"},
		"WorkspaceExecParams":    {"GrantID"},
	}

	fset := token.NewFileSet()
	checked := 0
	err := filepath.WalkDir(internalDir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			return nil
		}
		if !strings.HasSuffix(d.Name(), ".go") || strings.HasSuffix(d.Name(), "_test.go") {
			return nil
		}
		file, err := parser.ParseFile(fset, path, nil, 0)
		if err != nil {
			return err
		}
		ast.Inspect(file, func(n ast.Node) bool {
			cl, ok := n.(*ast.CompositeLit)
			if !ok {
				return true
			}
			typeName := ""
			switch expr := cl.Type.(type) {
			case *ast.SelectorExpr:
				typeName = expr.Sel.Name
			case *ast.Ident:
				typeName = expr.Name
			}
			reqFields, tracked := requiredByType[typeName]
			if !tracked {
				return true
			}
			checked++
			present := make(map[string]bool, len(cl.Elts))
			for _, elt := range cl.Elts {
				kv, ok := elt.(*ast.KeyValueExpr)
				if !ok {
					continue
				}
				if key, ok := kv.Key.(*ast.Ident); ok {
					present[key.Name] = true
				}
			}
			pos := fset.Position(cl.Pos())
			for _, field := range reqFields {
				if !present[field] {
					t.Errorf("%s:%d: %s literal is missing required %s field", pos.Filename, pos.Line, typeName, field)
				}
			}
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatalf("walk internal dir: %v", err)
	}
	if checked < 10 {
		t.Fatalf("expected to audit at least 10 topic/exec param literals, got %d", checked)
	}
}

func TestResolveIterationGrantFallbacks(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "grant.db"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer func() { _ = st.Close() }()

	// 1. Primary path: DispatchConfig provides GrantID/ScopeID/Purpose/Host/Cwd.
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:     "iter-d",
		Title:  "Dispatch Grant",
		Status: domain.IterationRunning,
	}, "evt-create-d", "test"); err != nil {
		t.Fatalf("create iter-d: %v", err)
	}
	if _, err := st.SaveDispatchConfig(ctx, store.DispatchConfig{
		IterationID:   "iter-d",
		Host:          "local",
		Cwd:           "/tmp/repo-d",
		GrantID:       "grant-d",
		ScopeID:       "scope-d",
		Purpose:       "work",
		ParentTopicID: "parent-d",
		Platform:      "web",
		Channel:       "chan-d",
	}); err != nil {
		t.Fatalf("save dispatch config: %v", err)
	}
	g := st.ResolveIterationGrant(ctx, "iter-d", "", "", "review")
	if g.GrantID != "grant-d" || g.ScopeID != "scope-d" || g.Purpose != "review" || g.ParentTopicID != "parent-d" {
		t.Fatalf("unexpected resolved grant from dispatch config: %+v", g)
	}

	// 2. Fallback path: ManagerConfig provides GrantID when DispatchConfig is absent; ScopeID defaults to iterID.
	if _, err := st.CreateIteration(ctx, domain.Iteration{
		ID:     "iter-m",
		Title:  "Manager Grant",
		Status: domain.IterationRunning,
	}, "evt-create-m", "test"); err != nil {
		t.Fatalf("create iter-m: %v", err)
	}
	if _, err := st.UpsertManagerConfig(ctx, store.ManagerConfig{
		IterationID: "iter-m",
		Platform:    "web",
		Channel:     "chan-m",
		Cwd:         "/tmp/repo-m",
		GrantID:     "grant-m",
		Purpose:     "plan",
	}); err != nil {
		t.Fatalf("save manager config: %v", err)
	}
	gm := st.ResolveIterationGrant(ctx, "iter-m", "", "", "work")
	if gm.GrantID != "grant-m" || gm.ScopeID != "iter-m" || gm.Purpose != "work" || gm.Cwd != "/tmp/repo-m" {
		t.Fatalf("unexpected resolved grant from manager config: %+v", gm)
	}

	// 3. Explicit override takes precedence.
	go1 := st.ResolveIterationGrant(ctx, "iter-d", "grant-override", "scope-override", "plan")
	if go1.GrantID != "grant-override" || go1.ScopeID != "scope-override" || go1.Purpose != "plan" {
		t.Fatalf("unexpected overridden grant: %+v", go1)
	}

	// Silence unused import if recovery package is referenced for type check.
	_ = recovery.DispatchRequest{}
}
