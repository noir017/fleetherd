package app

import (
	"context"
	"reflect"
	"testing"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

func TestRegisteredSurfaceMatchesBaseline(t *testing.T) {
	a := New(Options{})
	reg := NewRegistry()
	registerModules(reg, a)

	wantMethods := []string{
		"events.deliver",
		"iteration.artifact.list",
		"iteration.artifact.register",
		"iteration.artifact.verify",
		"iteration.execution.get",
		"iteration.execution.list",
		"iteration.execution.reconcile",
		"iteration.execution.start",
		"iteration.external.deliveries",
		"iteration.external.grant",
		"iteration.external.list",
		"iteration.external.revoke",
		"iteration.external.submit",
		"iteration.git.record.capture",
		"iteration.git.record.get",
		"iteration.git.record.list",
		"iteration.git.record.verify",
		"iteration.git.scope.get",
		"iteration.git.scope.set",
		"iteration.handoff.check",
		"iteration.handoff.inputs",
		"iteration.handoff.read",
		"iteration.info",
		"iteration.memory.archive",
		"iteration.memory.context",
		"iteration.memory.delete",
		"iteration.memory.get",
		"iteration.memory.list",
		"iteration.memory.purge",
		"iteration.memory.put",
		"iteration.memory.restore",
		"iteration.memory.revisions",
		"iteration.memory.search",
		"iteration.plan.approve",
		"iteration.plan.dispatchable",
		"iteration.plan.get",
		"iteration.plan.list",
		"iteration.plan.policy.get",
		"iteration.plan.policy.set",
		"iteration.plan.propose",
		"iteration.plan.reject",
		"iteration.recovery.audit.list",
		"iteration.recovery.get",
		"iteration.recovery.handle-failure",
		"iteration.recovery.health.list",
		"iteration.recovery.health.record",
		"iteration.recovery.reconcile",
		"iteration.recovery.tick",
		"iteration.schedule.delete",
		"iteration.schedule.fire",
		"iteration.schedule.get",
		"iteration.schedule.list",
		"iteration.schedule.occurrences",
		"iteration.schedule.pause",
		"iteration.schedule.resume",
		"iteration.schedule.upsert",
		"iteration.scheduler.config.get",
		"iteration.scheduler.config.set",
		"iteration.scheduler.lease.acquire",
		"iteration.scheduler.lease.get",
		"iteration.scheduler.lease.release",
		"iteration.scheduler.lease.renew",
		"iteration.scheduler.recover",
		"iteration.scheduler.status",
		"iteration.scheduler.wake",
		"iteration.verification.evaluate",
		"iteration.verification.freshness",
		"iteration.verification.get",
		"iteration.verification.invalidate",
		"iteration.verification.list",
		"iteration.verification.override.human",
		"iteration.verification.override.manager",
		"iteration.verification.policy.get",
		"iteration.verification.policy.set",
		"iteration.verification.reconcile",
		"iteration.verification.start",
		"iteration.worktree.create",
		"iteration.worktree.list",
		"iteration.worktree.reclaim",
		"services.invoke",
		"sessions.call",
		"views.asset",
		"views.call",
		"views.close",
		"views.open",
	}
	if got := reg.Methods(); !reflect.DeepEqual(got, wantMethods) {
		t.Fatalf("registered RPC methods mismatch:\ngot:  %v\nwant: %v", got, wantMethods)
	}

	wantActions := []string{
		"reviewer.submit_verdict",
		"tasks.submit",
		"worker.submit_result",
	}
	if got := reg.SessionActions(); !reflect.DeepEqual(got, wantActions) {
		t.Fatalf("registered session actions mismatch:\ngot:  %v\nwant: %v", got, wantActions)
	}

	wantViewMethods := []string{
		"ui.iteration.header",
		"ui.iterations.list",
		"ui.sync",
	}
	if got := reg.ViewMethods(); !reflect.DeepEqual(got, wantViewMethods) {
		t.Fatalf("registered view methods mismatch:\ngot:  %v\nwant: %v", got, wantViewMethods)
	}

	wantSources := []string{
		gatewayplugin.EventSourceGatewayTopics,
		gatewayplugin.TriggersEventSource,
	}
	if got := reg.EventSources(); !reflect.DeepEqual(got, wantSources) {
		t.Fatalf("registered event sources mismatch:\ngot:  %v\nwant: %v", got, wantSources)
	}

	wantCaps := []string{
		gatewayplugin.CapabilityEventsSubscribe,
		gatewayplugin.CapabilityGrantsScope,
		"operations.query",
		gatewayplugin.CapabilityServicesProvide,
		gatewayplugin.CapabilitySessionsActions,
		gatewayplugin.CapabilityTopicsManage,
		gatewayplugin.CapabilityTriggersManage,
		gatewayplugin.CapabilityUIViews,
		gatewayplugin.CapabilityWorkspaceExec,
		gatewayplugin.CapabilityWorkspaceFiles,
	}
	if got := reg.OptionalCapabilities(); !reflect.DeepEqual(got, wantCaps) {
		t.Fatalf("registered optional capabilities mismatch:\ngot:  %v\nwant: %v", got, wantCaps)
	}
}

func TestRegistryLifecycleExplicitOrdering(t *testing.T) {
	a := New(Options{})
	reg := NewRegistry()
	registerModules(reg, a)

	startups := reg.StartupHooks()
	wantStartups := []string{
		"core.subscribe-events",
		"c3b.execution.reconcile",
		"c4a.verification.reconcile",
		"d1a.views.watch",
		"c3c.scheduler.recover",
	}
	gotStartups := make([]string, len(startups))
	for i, h := range startups {
		gotStartups[i] = h.Name
	}
	if !reflect.DeepEqual(gotStartups, wantStartups) {
		t.Fatalf("startup hook order mismatch:\ngot:  %v\nwant: %v", gotStartups, wantStartups)
	}

	shutdowns := reg.ShutdownHooks()
	wantShutdowns := []string{
		"core.stop-bg",
		"d1a.views.stop",
		"core.close-storage",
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
