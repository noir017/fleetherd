package app

import (
	"bufio"
	"context"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

type registryBaseline struct {
	methods   []string
	viewMethods []string
	actions   []string
	sources   []string
	caps      []string
	startups  []orderedName
	shutdowns []orderedName
}

type orderedName struct {
	order int
	name  string
}

func loadRegistryBaseline(t *testing.T) registryBaseline {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join("testdata", "registry", "*.txt"))
	if err != nil {
		t.Fatalf("glob registry baseline files: %v", err)
	}
	if len(paths) == 0 {
		t.Fatalf("no registry baseline files found under testdata/registry/*.txt")
	}
	sort.Strings(paths)

	methods := make(map[string]string)
	viewMethods := make(map[string]string)
	actions := make(map[string]string)
	sources := make(map[string]struct{})
	caps := make(map[string]struct{})
	startups := make(map[string]orderedName)
	shutdowns := make(map[string]orderedName)

	for _, p := range paths {
		f, err := os.Open(p)
		if err != nil {
			t.Fatalf("open %s: %v", p, err)
		}
		sc := bufio.NewScanner(f)
		lineNo := 0
		for sc.Scan() {
			lineNo++
			line := strings.TrimSpace(sc.Text())
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			fields := strings.Fields(line)
			switch fields[0] {
			case "method":
				if len(fields) != 2 {
					t.Fatalf("%s:%d: want 'method <name>'", p, lineNo)
				}
				if prev, dup := methods[fields[1]]; dup {
					t.Fatalf("%s:%d: duplicate method %q (already in %s)", p, lineNo, fields[1], prev)
				}
				methods[fields[1]] = p
			case "viewmethod":
				if len(fields) != 2 {
					t.Fatalf("%s:%d: want 'viewmethod <name>'", p, lineNo)
				}
				if prev, dup := viewMethods[fields[1]]; dup {
					t.Fatalf("%s:%d: duplicate viewmethod %q (already in %s)", p, lineNo, fields[1], prev)
				}
				viewMethods[fields[1]] = p
			case "action":
				if len(fields) != 2 {
					t.Fatalf("%s:%d: want 'action <name>'", p, lineNo)
				}
				if prev, dup := actions[fields[1]]; dup {
					t.Fatalf("%s:%d: duplicate action %q (already in %s)", p, lineNo, fields[1], prev)
				}
				actions[fields[1]] = p
			case "source":
				if len(fields) != 2 {
					t.Fatalf("%s:%d: want 'source <name>'", p, lineNo)
				}
				sources[fields[1]] = struct{}{}
			case "cap":
				if len(fields) != 2 {
					t.Fatalf("%s:%d: want 'cap <name>'", p, lineNo)
				}
				caps[fields[1]] = struct{}{}
			case "startup", "shutdown":
				if len(fields) != 3 {
					t.Fatalf("%s:%d: want '%s <order> <name>'", p, lineNo, fields[0])
				}
				ord, err := strconv.Atoi(fields[1])
				if err != nil {
					t.Fatalf("%s:%d: invalid order %q: %v", p, lineNo, fields[1], err)
				}
				target := startups
				if fields[0] == "shutdown" {
					target = shutdowns
				}
				if _, dup := target[fields[2]]; dup {
					t.Fatalf("%s:%d: duplicate %s hook %q", p, lineNo, fields[0], fields[2])
				}
				target[fields[2]] = orderedName{order: ord, name: fields[2]}
			default:
				t.Fatalf("%s:%d: unknown entry kind %q", p, lineNo, fields[0])
			}
		}
		if err := sc.Err(); err != nil {
			_ = f.Close()
			t.Fatalf("scan %s: %v", p, err)
		}
		_ = f.Close()
	}

	out := registryBaseline{}
	for k := range methods {
		out.methods = append(out.methods, k)
	}
	sort.Strings(out.methods)
	for k := range viewMethods {
		out.viewMethods = append(out.viewMethods, k)
	}
	sort.Strings(out.viewMethods)
	for k := range actions {
		out.actions = append(out.actions, k)
	}
	sort.Strings(out.actions)
	for k := range sources {
		out.sources = append(out.sources, k)
	}
	sort.Strings(out.sources)
	for k := range caps {
		out.caps = append(out.caps, k)
	}
	sort.Strings(out.caps)
	for _, v := range startups {
		out.startups = append(out.startups, v)
	}
	sort.Slice(out.startups, func(i, j int) bool {
		if out.startups[i].order != out.startups[j].order {
			return out.startups[i].order < out.startups[j].order
		}
		return out.startups[i].name < out.startups[j].name
	})
	for _, v := range shutdowns {
		out.shutdowns = append(out.shutdowns, v)
	}
	sort.Slice(out.shutdowns, func(i, j int) bool {
		if out.shutdowns[i].order != out.shutdowns[j].order {
			return out.shutdowns[i].order < out.shutdowns[j].order
		}
		return out.shutdowns[i].name < out.shutdowns[j].name
	})
	return out
}

func TestRegisteredSurfaceMatchesBaseline(t *testing.T) {
	a := New(Options{})
	reg := NewRegistry()
	registerModules(reg, a)
	want := loadRegistryBaseline(t)

	if got := reg.Methods(); !reflect.DeepEqual(got, want.methods) {
		t.Fatalf("registered RPC methods mismatch:\ngot:  %v\nwant: %v", got, want.methods)
	}
	if got := reg.ViewMethods(); !reflect.DeepEqual(got, want.viewMethods) {
		t.Fatalf("registered view methods mismatch:\ngot:  %v\nwant: %v", got, want.viewMethods)
	}
	if got := reg.SessionActions(); !reflect.DeepEqual(got, want.actions) {
		t.Fatalf("registered session actions mismatch:\ngot:  %v\nwant: %v", got, want.actions)
	}
	if got := reg.EventSources(); !reflect.DeepEqual(got, want.sources) {
		t.Fatalf("registered event sources mismatch:\ngot:  %v\nwant: %v", got, want.sources)
	}
	if got := reg.OptionalCapabilities(); !reflect.DeepEqual(got, want.caps) {
		t.Fatalf("registered optional capabilities mismatch:\ngot:  %v\nwant: %v", got, want.caps)
	}
}

func TestRegistryLifecycleExplicitOrdering(t *testing.T) {
	a := New(Options{})
	reg := NewRegistry()
	registerModules(reg, a)
	want := loadRegistryBaseline(t)

	startups := reg.StartupHooks()
	wantStartups := make([]string, len(want.startups))
	for i, h := range want.startups {
		wantStartups[i] = h.name
	}
	gotStartups := make([]string, len(startups))
	for i, h := range startups {
		gotStartups[i] = h.Name
	}
	if !reflect.DeepEqual(gotStartups, wantStartups) {
		t.Fatalf("startup hook order mismatch:\ngot:  %v\nwant: %v", gotStartups, wantStartups)
	}

	shutdowns := reg.ShutdownHooks()
	wantShutdowns := make([]string, len(want.shutdowns))
	for i, h := range want.shutdowns {
		wantShutdowns[i] = h.name
	}
	gotShutdowns := make([]string, len(shutdowns))
	for i, h := range shutdowns {
		gotShutdowns[i] = h.Name
	}
	if !reflect.DeepEqual(gotShutdowns, wantShutdowns) {
		t.Fatalf("shutdown hook order mismatch:\ngot:  %v\nwant: %v", gotShutdowns, wantShutdowns)
	}
}

func TestRegistryRejectsDuplicateRegistrations(t *testing.T) {
	expectPanic := func(name string, fn func()) {
		t.Helper()
		defer func() {
			if r := recover(); r == nil {
				t.Fatalf("%s: expected panic on duplicate registration", name)
			}
		}()
		fn()
	}

	expectPanic("sessionAction", func() {
		r := NewRegistry()
		r.RegisterSessionAction("dup.action", nil)
		r.RegisterSessionAction("dup.action", nil)
	})
	expectPanic("viewMethod", func() {
		r := NewRegistry()
		r.RegisterViewMethod("dup.view", nil)
		r.RegisterViewMethod("dup.view", nil)
	})
	expectPanic("eventHandler", func() {
		r := NewRegistry()
		r.RegisterEventHandler("dup.ev", "src", 100, nil)
		r.RegisterEventHandler("dup.ev", "src", 200, nil)
	})
	expectPanic("gapHandler", func() {
		r := NewRegistry()
		r.RegisterGapHandler("dup.gap", 100, nil)
		r.RegisterGapHandler("dup.gap", 200, nil)
	})
	expectPanic("startupHook", func() {
		r := NewRegistry()
		r.RegisterStartup("dup.start", 100, func(context.Context, *gatewayplugin.Plugin) error { return nil })
		r.RegisterStartup("dup.start", 200, func(context.Context, *gatewayplugin.Plugin) error { return nil })
	})
	expectPanic("shutdownHook", func() {
		r := NewRegistry()
		r.RegisterShutdown("dup.stop", 100, func(context.Context) error { return nil })
		r.RegisterShutdown("dup.stop", 200, func(context.Context) error { return nil })
	})
	expectPanic("module", func() {
		registerModule("c5a", func(*Registry, *App) {})
	})
}
