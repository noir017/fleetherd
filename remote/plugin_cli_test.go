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

func newTestDaemonWithEnv(t *testing.T, home, ns, version string, baseEnv []string) *daemon {
	t.Helper()
	d := newTestDaemon(t, home, ns, version, "/usr/bin:/bin")
	d.env = &shellEnv{capture: func() ([]string, string) { return append([]string(nil), baseEnv...), "test" }}
	if err := d.ensurePluginCliEnv(); err != nil {
		t.Fatalf("ensurePluginCliEnv(%s): %v", ns, err)
	}
	return d
}

func assertPathOrder(t *testing.T, pathVal string, wantOrder ...string) {
	t.Helper()
	parts := strings.Split(pathVal, string(os.PathListSeparator))
	indexOf := func(dir string) int {
		for i, p := range parts {
			if p == dir {
				return i
			}
		}
		return -1
	}
	prev := -1
	for _, dir := range wantOrder {
		idx := indexOf(dir)
		if idx < 0 {
			t.Fatalf("PATH missing %q; PATH=%q", dir, pathVal)
		}
		if idx <= prev {
			t.Fatalf("PATH order wrong: %q at %d not after previous %d; PATH=%q", dir, idx, prev, pathVal)
		}
		prev = idx
	}
}

func assertPathOnce(t *testing.T, pathVal string, dirs ...string) {
	t.Helper()
	parts := strings.Split(pathVal, string(os.PathListSeparator))
	for _, dir := range dirs {
		count := 0
		for _, p := range parts {
			if p == dir {
				count++
			}
		}
		if count != 1 {
			t.Fatalf("PATH has %q %d times (want 1); PATH=%q", dir, count, pathVal)
		}
	}
}

func TestPluginCliEnv_NestedTwoAndThreeLevels(t *testing.T) {
	home := t.TempDir()
	userBin := filepath.Join(home, "user-bin")
	if err := os.MkdirAll(userBin, 0o755); err != nil {
		t.Fatal(err)
	}
	userEnv := filepath.Join(home, "user-env.sh")
	userEnvBody := "export USER_ENV_RAN=yes\n" +
		"export USER_ENV_COUNT=$(( ${USER_ENV_COUNT:-0} + 1 ))\n" +
		"PATH=" + shellQuote(userBin) + "\"${PATH:+:$PATH}\"\n" +
		"export PATH\n"
	if err := os.WriteFile(userEnv, []byte(userEnvBody), 0o600); err != nil {
		t.Fatal(err)
	}

	baseEnv := []string{
		"PATH=/usr/bin:/bin",
		"HOME=" + home,
		"BASH_ENV=" + userEnv,
	}
	dOuter := newTestDaemonWithEnv(t, home, "gw-outer", "v-outer", baseEnv)
	if _, _, err := dOuter.opSyncPluginCli([]string{"outer-only"}); err != nil {
		t.Fatal(err)
	}

	dMid := newTestDaemonWithEnv(t, home, "gw-mid", "v-mid", dOuter.agentEnv(nil, nil))
	if _, _, err := dMid.opSyncPluginCli([]string{"mid-only"}); err != nil {
		t.Fatal(err)
	}

	dInner := newTestDaemonWithEnv(t, home, "gw-inner", "v-inner", dMid.agentEnv(nil, nil))
	if _, _, err := dInner.opSyncPluginCli([]string{"inner-only"}); err != nil {
		t.Fatal(err)
	}
	for _, layer := range []struct {
		d    *daemon
		name string
	}{{dOuter, "outer"}, {dMid, "mid"}, {dInner, "inner"}} {
		if err := os.WriteFile(filepath.Join(layer.d.pluginBinDir, "shared"), []byte("#!/bin/sh\necho "+layer.name+"\n"), 0o700); err != nil {
			t.Fatal(err)
		}
	}

	for _, flag := range []string{"-lc", "-c"} {
		t.Run("bash"+flag, func(t *testing.T) {
			runBash := func(d *daemon, script string) string {
				t.Helper()
				cmd := exec.Command("/bin/bash", flag, script)
				cmd.Env = d.agentEnv(nil, nil)
				out, err := cmd.CombinedOutput()
				if err != nil {
					t.Fatalf("bash %s failed for %s: %v (out=%q)", flag, d.ns, err, string(out))
				}
				return string(out)
			}

			// Two-level nesting: mid inside outer.
			out2 := runBash(dMid, "printf 'RAN=%s COUNT=%s\\n' \"$USER_ENV_RAN\" \"$USER_ENV_COUNT\"; printf 'SHARED=%s\\nOUTER=%s\\n' \"$(shared)\" \"$(command -v outer-only)\"; mid-only ok; printf 'PATH=%s\\n' \"$PATH\"")
			if !strings.Contains(out2, "RAN=yes COUNT=1") {
				t.Fatalf("two-level: user BASH_ENV did not run once: %q", out2)
			}
			if !strings.Contains(out2, "SHARED=mid") {
				t.Fatalf("two-level: expected inner `shared` to win, got %q", out2)
			}
			if !strings.Contains(out2, "OUTER="+filepath.Join(dOuter.pluginBinDir, "outer-only")) {
				t.Fatalf("two-level: expected outer-only command to remain reachable, got %q", out2)
			}
			if !strings.Contains(out2, "REMOTE_CLI:"+dMid.sockPath+":plugin-cli mid-only ok") {
				t.Fatalf("two-level: expected `mid-only` to invoke mid cli, got %q", out2)
			}
			var gotPath2 string
			for _, line := range strings.Split(out2, "\n") {
				if p, ok := strings.CutPrefix(line, "PATH="); ok {
					gotPath2 = p
				}
			}
			assertPathOrder(t, gotPath2, dMid.binDir, dMid.pluginBinDir, dOuter.binDir, dOuter.pluginBinDir, userBin)
			assertPathOnce(t, gotPath2, dMid.binDir, dMid.pluginBinDir, dOuter.binDir, dOuter.pluginBinDir)

			// Three-level nesting: inner inside mid inside outer, including a sub-bash invocation.
			out3 := runBash(dInner, "printf 'RAN=%s COUNT=%s\\n' \"$USER_ENV_RAN\" \"$USER_ENV_COUNT\"; printf 'SHARED=%s\\nSUB=%s\\nMID=%s\\nOUTER=%s\\n' \"$(shared)\" \"$(bash "+flag+" shared)\" \"$(command -v mid-only)\" \"$(command -v outer-only)\"; inner-only hi; printf 'PATH=%s\\n' \"$PATH\"; printf 'SUBPATH=%s\\n' \"$(bash "+flag+" 'printf \"%s\" \"$PATH\"')\"")
			if !strings.Contains(out3, "RAN=yes COUNT=1") {
				t.Fatalf("three-level: user BASH_ENV did not run once: %q", out3)
			}
			if !strings.Contains(out3, "SHARED=inner") {
				t.Fatalf("three-level: expected innermost `shared` to win, got %q", out3)
			}
			if !strings.Contains(out3, "SUB=inner") {
				t.Fatalf("three-level: expected sub-bash `shared` to resolve to inner, got %q", out3)
			}
			if !strings.Contains(out3, "MID="+filepath.Join(dMid.pluginBinDir, "mid-only")) {
				t.Fatalf("three-level: expected mid-only command to work, got %q", out3)
			}
			if !strings.Contains(out3, "OUTER="+filepath.Join(dOuter.pluginBinDir, "outer-only")) {
				t.Fatalf("three-level: expected outer-only command to work, got %q", out3)
			}
			if !strings.Contains(out3, "REMOTE_CLI:"+dInner.sockPath+":plugin-cli inner-only hi") {
				t.Fatalf("three-level: expected `inner-only` to invoke inner cli, got %q", out3)
			}
			var gotPath3, gotSubPath3 string
			for _, line := range strings.Split(out3, "\n") {
				if p, ok := strings.CutPrefix(line, "PATH="); ok {
					gotPath3 = p
				} else if p, ok := strings.CutPrefix(line, "SUBPATH="); ok {
					gotSubPath3 = p
				}
			}
			assertPathOrder(t, gotPath3, dInner.binDir, dInner.pluginBinDir, dMid.binDir, dMid.pluginBinDir, dOuter.binDir, dOuter.pluginBinDir, userBin)
			assertPathOnce(t, gotPath3, dInner.binDir, dInner.pluginBinDir, dMid.binDir, dMid.pluginBinDir, dOuter.binDir, dOuter.pluginBinDir)
			assertPathOrder(t, gotSubPath3, dInner.binDir, dInner.pluginBinDir, dMid.binDir, dMid.pluginBinDir, dOuter.binDir, dOuter.pluginBinDir, userBin)
			assertPathOnce(t, gotSubPath3, dInner.binDir, dInner.pluginBinDir, dMid.binDir, dMid.pluginBinDir, dOuter.binDir, dOuter.pluginBinDir)
		})
	}
}

func TestPluginCliEnv_PathsWithSpaces(t *testing.T) {
	home := filepath.Join(t.TempDir(), "my home dir")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	userBin := filepath.Join(home, "user bin")
	if err := os.MkdirAll(userBin, 0o755); err != nil {
		t.Fatal(err)
	}
	userEnv := filepath.Join(home, "user env.sh")
	userEnvBody := "PATH=" + shellQuote(userBin) + "\"${PATH:+:$PATH}\"\nexport PATH\n"
	if err := os.WriteFile(userEnv, []byte(userEnvBody), 0o600); err != nil {
		t.Fatal(err)
	}
	baseEnv := []string{
		"PATH=/usr/bin:/bin",
		"HOME=" + home,
		"BASH_ENV=" + userEnv,
	}
	dOuter := newTestDaemonWithEnv(t, home, "gw-outer", "v-outer", baseEnv)
	dInner := newTestDaemonWithEnv(t, home, "gw-inner", "v-inner", dOuter.agentEnv(nil, nil))

	cmd := exec.Command("/bin/bash", "-c", "printf 'PATH=%s\\n' \"$PATH\"")
	cmd.Env = dInner.agentEnv(nil, nil)
	outBytes, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("bash -c with spaced paths failed: %v (out=%q)", err, string(outBytes))
	}
	var gotPath string
	for _, line := range strings.Split(string(outBytes), "\n") {
		if p, ok := strings.CutPrefix(line, "PATH="); ok {
			gotPath = p
		}
	}
	assertPathOrder(t, gotPath, dInner.binDir, dInner.pluginBinDir, dOuter.binDir, dOuter.pluginBinDir, userBin)
	assertPathOnce(t, gotPath, dInner.binDir, dInner.pluginBinDir, dOuter.binDir, dOuter.pluginBinDir)
}

func TestPluginCliEnv_NestedInsideLegacyOuterEnv(t *testing.T) {
	for _, withUserEnv := range []bool{false, true} {
		name := "without-user-env"
		if withUserEnv {
			name = "with-user-env"
		}
		t.Run(name, func(t *testing.T) {
			home := t.TempDir()
			outerBin := filepath.Join(home, "legacy-outer-bin")
			outerPluginBin := filepath.Join(home, "legacy-outer-pbin")
			for _, dir := range []string{outerBin, outerPluginBin} {
				if err := os.MkdirAll(dir, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			// Pre-fix env.sh that unconditionally sources FLEETHERD_ORIG_BASH_ENV.
			legacyEnv := filepath.Join(home, "legacy-env.sh")
			legacyBody := "# Generated by fleetherd-remote for BASH_ENV; do not edit.\n" +
				"if [ -n \"${FLEETHERD_ORIG_BASH_ENV:-}\" ] && [ -r \"${FLEETHERD_ORIG_BASH_ENV}\" ]; then\n" +
				"  . \"${FLEETHERD_ORIG_BASH_ENV}\"\n" +
				"fi\n" +
				"case \":${PATH:-}:\" in *:" + shellQuote(outerPluginBin) + ":*) ;; *) PATH=" + shellQuote(outerPluginBin) + "\"${PATH:+:$PATH}\" ;; esac\n" +
				"case \":${PATH:-}:\" in *:" + shellQuote(outerBin) + ":*) ;; *) PATH=" + shellQuote(outerBin) + "\"${PATH:+:$PATH}\" ;; esac\n" +
				"export PATH\n"
			if err := os.WriteFile(legacyEnv, []byte(legacyBody), 0o600); err != nil {
				t.Fatal(err)
			}

			baseEnv := []string{
				"PATH=" + outerBin + ":" + outerPluginBin + ":/usr/bin:/bin",
				"HOME=" + home,
				"BASH_ENV=" + legacyEnv,
			}
			if withUserEnv {
				userEnv := filepath.Join(home, "user-env.sh")
				if err := os.WriteFile(userEnv, []byte("export USER_ENV_RAN=yes\nexport USER_ENV_COUNT=$(( ${USER_ENV_COUNT:-0} + 1 ))\n"), 0o600); err != nil {
					t.Fatal(err)
				}
				baseEnv = append(baseEnv, "FLEETHERD_ORIG_BASH_ENV="+userEnv)
			}

			dInner := newTestDaemonWithEnv(t, home, "gw-inner", "v-inner", baseEnv)
			cmd := exec.Command("/bin/bash", "-lc", "printf 'RAN=%s COUNT=%s\\nPATH=%s\\n' \"${USER_ENV_RAN:-}\" \"${USER_ENV_COUNT:-0}\" \"$PATH\"")
			cmd.Env = dInner.agentEnv(nil, nil)
			outBytes, err := cmd.CombinedOutput()
			out := string(outBytes)
			if err != nil {
				t.Fatalf("nested inside legacy env.sh failed: %v (out=%q)", err, out)
			}
			if withUserEnv && !strings.Contains(out, "RAN=yes COUNT=1") {
				t.Fatalf("expected user BASH_ENV to run once, got %q", out)
			}
			var gotPath string
			for _, line := range strings.Split(out, "\n") {
				if p, ok := strings.CutPrefix(line, "PATH="); ok {
					gotPath = p
				}
			}
			assertPathOrder(t, gotPath, dInner.binDir, dInner.pluginBinDir, outerBin, outerPluginBin)
		})
	}
}
