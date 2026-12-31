package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func newTestDaemon(t *testing.T, home, ns, version, loginPath string) *daemon {
	t.Helper()
	t.Setenv("HOME", home)
	runDir := runDirFor(ns)
	binDir := binDirFor(version)
	if err := os.MkdirAll(runDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatal(err)
	}
	fakeCli := filepath.Join(binDir, "fleetherd")
	if err := os.WriteFile(fakeCli, []byte("#!/bin/sh\nprintf 'REMOTE_CLI:%s:%s\\n' \"$FLEETHERD_REMOTE_SOCK\" \"$*\"\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	return &daemon{
		ns:           ns,
		version:      version,
		instance:     "inst-" + ns,
		sockPath:     sockPathFor(ns),
		binDir:       binDir,
		pluginBinDir: pluginBinDirFor(ns),
		envFile:      envFileFor(ns),
		env:          &shellEnv{capture: func() ([]string, string) { return []string{"PATH=" + loginPath, "HOME=" + home}, "test" }},
	}
}

func TestSyncPluginCli_IsolationAndDynamicLifecycle(t *testing.T) {
	home := t.TempDir()
	existingDir := filepath.Join(home, "existing-bin")
	if err := os.MkdirAll(existingDir, 0o755); err != nil {
		t.Fatal(err)
	}
	takenBin := filepath.Join(existingDir, "taken-tool")
	if err := os.WriteFile(takenBin, []byte("#!/bin/sh\necho original\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	loginPath := existingDir + ":/usr/bin:/bin"

	// Two gateways sharing the same host and remote version must have isolated plugin-bin dirs.
	dA := newTestDaemon(t, home, "gw-alpha", "4.8.0-test", loginPath)
	dB := newTestDaemon(t, home, "gw-beta", "4.8.0-test", loginPath)

	if dA.pluginBinDir == dB.pluginBinDir {
		t.Fatalf("expected distinct per-namespace pluginBinDir, both got %s", dA.pluginBinDir)
	}
	if !strings.Contains(dA.pluginBinDir, filepath.Join("run", "gw-alpha", "bin")) {
		t.Fatalf("unexpected pluginBinDir for gw-alpha: %s", dA.pluginBinDir)
	}

	// Gateway A enables `demo` and `taken-tool`; Gateway B enables `other`.
	resA, _, err := dA.opSyncPluginCli([]string{"demo", "taken-tool"})
	if err != nil {
		t.Fatalf("opSyncPluginCli A failed: %v", err)
	}
	mapA := resA.(map[string]any)
	activeA := mapA["active"].([]string)
	skippedA := mapA["skipped"].([]map[string]string)
	if len(activeA) != 1 || activeA[0] != "demo" {
		t.Fatalf("expected active=[demo], got %v", activeA)
	}
	if len(skippedA) != 1 || skippedA[0]["name"] != "taken-tool" || skippedA[0]["path"] != takenBin {
		t.Fatalf("expected skipped taken-tool at %s, got %v", takenBin, skippedA)
	}
	// Existing command on PATH must remain untouched.
	orig, _ := os.ReadFile(takenBin)
	if !strings.Contains(string(orig), "echo original") {
		t.Fatalf("existing PATH binary was modified: %s", string(orig))
	}

	resB, _, err := dB.opSyncPluginCli([]string{"other"})
	if err != nil {
		t.Fatalf("opSyncPluginCli B failed: %v", err)
	}
	if activeB := resB.(map[string]any)["active"].([]string); len(activeB) != 1 || activeB[0] != "other" {
		t.Fatalf("expected active=[other] for B, got %v", activeB)
	}

	// Gateway A's login shell (`bash -lc`) sees `demo` (not `other`), via BASH_ENV without dotfiles.
	runBashLC := func(d *daemon, script string) (string, error) {
		cmd := exec.Command("/bin/bash", "-lc", script)
		cmd.Env = d.agentEnv(nil, nil)
		out, err := cmd.CombinedOutput()
		return string(out), err
	}

	outA, err := runBashLC(dA, "demo pause abc --now")
	if err != nil {
		t.Fatalf("gw-alpha bash -lc failed: %v (out=%q)", err, outA)
	}
	if !strings.Contains(outA, "REMOTE_CLI:"+dA.sockPath+":plugin-cli demo pause abc --now") {
		t.Fatalf("unexpected gw-alpha output: %q", outA)
	}
	if _, err := runBashLC(dA, "command -v other"); err == nil {
		t.Fatalf("gw-alpha must not see gw-beta's plugin command `other`")
	}

	outB, err := runBashLC(dB, "other ping")
	if err != nil {
		t.Fatalf("gw-beta bash -lc failed: %v (out=%q)", err, outB)
	}
	if !strings.Contains(outB, "REMOTE_CLI:"+dB.sockPath+":plugin-cli other ping") {
		t.Fatalf("unexpected gw-beta output: %q", outB)
	}
	if _, err := runBashLC(dB, "command -v demo"); err == nil {
		t.Fatalf("gw-beta must not see gw-alpha's plugin command `demo`")
	}

	// Disabling `demo` on gw-alpha removes it immediately without restarting the shell env;
	// re-enabling restores it.
	if _, _, err := dA.opSyncPluginCli(nil); err != nil {
		t.Fatalf("disable sync failed: %v", err)
	}
	if _, err := runBashLC(dA, "command -v demo"); err == nil {
		t.Fatalf("expected `demo` to disappear after disable")
	}
	if _, _, err := dA.opSyncPluginCli([]string{"demo"}); err != nil {
		t.Fatalf("re-enable sync failed: %v", err)
	}
	outA2, err := runBashLC(dA, "demo status")
	if err != nil || !strings.Contains(outA2, "REMOTE_CLI:"+dA.sockPath+":plugin-cli demo status") {
		t.Fatalf("expected `demo` to reappear after re-enable: err=%v out=%q", err, outA2)
	}
}

func TestSyncPluginCli_RejectsReservedAndInvalidNames(t *testing.T) {
	home := t.TempDir()
	d := newTestDaemon(t, home, "gw-sec", "4.8.0-test", "/usr/bin:/bin")

	for _, bad := range []string{"fleetherd", "fh", "talkcode", "start", "setup", "doctor", "../evil", "BadCase", "a/b", ""} {
		if _, _, err := d.opSyncPluginCli([]string{bad}); err == nil {
			t.Errorf("expected opSyncPluginCli(%q) to be rejected", bad)
		}
	}
}
