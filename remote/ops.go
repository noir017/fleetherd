package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

// One-shot operations (`rpc` frames): the filesystem and command access the gateway used to have
// for free when its agents ran on its own disk — reading the tail of a Claude Code transcript,
// placing an inbound attachment, listing a workspace for `/cd`, linking the bundled skill, running a
// preLaunch hook. Each answers with `rpc-ok` (a JSON `res`, plus a body for file contents and
// command output) or `rpc-err`.

const (
	defaultReadMax = 8 << 20
	// A frame body is capped at maxBodyBytes; the gateway reads bigger files in chunks (`offset`).
	readChunkCap  = maxBodyBytes - (64 << 10)
	defaultRunMax = 1 << 20
	runMaxCap     = 8 << 20
)

func (d *daemon) handleRPC(gen uint64, h *Header, body []byte) {
	ctx, cancel := context.WithCancel(context.Background())
	d.mu.Lock()
	d.rpcs[h.Rid] = cancel
	d.mu.Unlock()
	defer func() {
		d.mu.Lock()
		delete(d.rpcs, h.Rid)
		d.mu.Unlock()
		cancel()
	}()

	res, out, err := d.op(ctx, h, body)
	if err != nil {
		d.link.send(gen, &Header{T: "rpc-err", Rid: h.Rid, Error: err.Error()}, nil, false)
		return
	}
	raw, err := json.Marshal(res)
	if err != nil {
		d.link.send(gen, &Header{T: "rpc-err", Rid: h.Rid, Error: err.Error()}, nil, false)
		return
	}
	d.link.send(gen, &Header{T: "rpc-ok", Rid: h.Rid, Res: raw}, out, false)
}

func (d *daemon) op(ctx context.Context, h *Header, body []byte) (any, []byte, error) {
	path := expandHome(h.Path)
	switch h.Op {
	case "stat":
		return opStat(path)
	case "listDir":
		return opListDir(path)
	case "mkdirp":
		mode := fs.FileMode(0o755)
		if h.Mode != 0 {
			mode = fs.FileMode(h.Mode)
		}
		return map[string]any{}, nil, os.MkdirAll(path, mode)
	case "readFile":
		return opReadFile(path, h.Max, h.Offset)
	case "readTail":
		return opReadTail(path, h.Max, h.Grep, h.Fields)
	case "writeFile":
		if h.Atomic {
			return opWriteFileAtomic(path, body, h.Mode, h.Append)
		}
		return opWriteFile(path, body, h.Mode, h.Append)
	case "editWrite":
		return opEditWrite(path, body, h.MtimeMs, h.Size, h.Sha256, h.ExpectMissing, h.Force)
	case "stageWrite":
		return d.opStageWrite(h.ID, path, h.Offset, body)
	case "stageCommit":
		return d.opStageCommit(h.ID, path, h.Offset, h.MtimeMs, h.Size, h.Sha256, h.ExpectMissing, h.Force)
	case "stageAbort":
		return d.opStageAbort(h.ID)
	case "rename":
		return opRename(path, expandHome(h.Target), expandHome(h.Owned))
	case "removeEntry":
		return opRemoveEntry(path, expandHome(h.Owned))
	case "ensureLink":
		return opEnsureLink(expandHome(h.Target), path, expandHome(h.Requires), expandHome(h.Owned))
	case "removeLink":
		return opRemoveLink(path, expandHome(h.Owned))
	case "removePath":
		return opRemovePath(path, expandHome(h.Owned))
	case "listFiles":
		return opListFiles(path)
	case "sweepSkillLinks":
		return opSweepSkillLinks(path)
	case "syncPluginCli":
		return d.opSyncPluginCli(h.Argv)
	case "run":
		return d.opRun(ctx, h, body)
	case "relay":
		return d.opRelay(h)
	}
	return nil, nil, fmt.Errorf("unknown operation %q", h.Op)
}

const pluginCliShimMarker = "# fleetherd-plugin-cli"

func normalizeDirPath(p string) string {
	if resolved, err := filepath.EvalSymlinks(p); err == nil {
		return filepath.Clean(resolved)
	}
	return filepath.Clean(p)
}

func lookPathExcluding(name, pathEnv string, exclude []string) string {
	excluded := make(map[string]bool, len(exclude))
	for _, d := range exclude {
		if d != "" {
			excluded[normalizeDirPath(d)] = true
		}
	}
	for _, dir := range filepath.SplitList(pathEnv) {
		if dir == "" {
			continue
		}
		if excluded[normalizeDirPath(dir)] {
			continue
		}
		if p := filepath.Join(dir, name); isExecutable(p) {
			return p
		}
	}
	return ""
}

func isOwnPluginCliShim(p string) bool {
	st, err := os.Lstat(p)
	if err != nil || !st.Mode().IsRegular() {
		return false
	}
	data, err := os.ReadFile(p)
	if err != nil {
		return false
	}
	return strings.HasPrefix(string(data), "#!/bin/sh\n"+pluginCliShimMarker+"\n")
}

func (d *daemon) opSyncPluginCli(names []string) (any, []byte, error) {
	if err := d.ensurePluginCliEnv(); err != nil {
		return nil, nil, err
	}
	loginPath := envGet(d.env.get(), "PATH")
	exclude := []string{d.binDir, d.pluginBinDir}

	active := make([]string, 0, len(names))
	activeSet := make(map[string]bool, len(names))
	skipped := make([]map[string]string, 0)

	for _, name := range names {
		if !pluginCliNameRe.MatchString(name) || reservedPluginCliNames[name] {
			return nil, nil, fmt.Errorf("invalid or reserved plugin CLI command name %q", name)
		}
		if activeSet[name] {
			continue
		}
		if existing := lookPathExcluding(name, loginPath, exclude); existing != "" {
			skipped = append(skipped, map[string]string{"name": name, "path": existing})
			continue
		}
		shimPath := filepath.Join(d.pluginBinDir, name)
		fallbackCli := filepath.Join(d.binDir, "fleetherd")
		script := "#!/bin/sh\n" +
			pluginCliShimMarker + "\n" +
			"exec \"${FLEETHERD_REMOTE_CLI:-" + fallbackCli + "}\" plugin-cli " + shellQuote(name) + " \"$@\"\n"
		if _, err := os.Lstat(shimPath); err == nil && !isOwnPluginCliShim(shimPath) {
			skipped = append(skipped, map[string]string{"name": name, "path": shimPath})
			continue
		}
		if existing, err := os.ReadFile(shimPath); err != nil || string(existing) != script {
			if err := os.WriteFile(shimPath, []byte(script), 0o700); err != nil {
				return nil, nil, err
			}
		}
		activeSet[name] = true
		active = append(active, name)
	}

	if entries, err := os.ReadDir(d.pluginBinDir); err == nil {
		for _, e := range entries {
			if activeSet[e.Name()] {
				continue
			}
			full := filepath.Join(d.pluginBinDir, e.Name())
			if isOwnPluginCliShim(full) {
				_ = os.Remove(full)
			}
		}
	}

	return map[string]any{"active": active, "skipped": skipped}, nil, nil
}

func opStat(path string) (any, []byte, error) {
	st, err := os.Stat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return map[string]any{"exists": false}, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	return map[string]any{
		"exists": true, "dir": st.IsDir(), "size": st.Size(), "mtimeMs": st.ModTime().UnixMilli(),
		// The permission bits, so the editor can tell a read-only file from a writable one before
		// it offers to save. Not the type bits: os.FileMode.Perm keeps exactly what chmod takes.
		"mode": uint32(st.Mode().Perm()),
	}, nil, nil
}

// opListDir lists a directory with each entry's type AFTER following symlinks — what the gateway's
// `/cd` scan asks of stat (workdir-scan.ts): a workspace of links into mounted volumes is normal.
func opListDir(path string) (any, []byte, error) {
	entries, err := os.ReadDir(path)
	if err != nil {
		return nil, nil, err
	}
	type entry struct {
		Name string `json:"name"`
		Dir  bool   `json:"dir"`
	}
	out := make([]entry, 0, len(entries))
	for _, e := range entries {
		st, err := os.Stat(filepath.Join(path, e.Name()))
		if err != nil {
			continue // a broken link, or gone since the listing
		}
		out = append(out, entry{Name: e.Name(), Dir: st.IsDir()})
	}
	return map[string]any{"entries": out}, nil, nil
}

// opReadFile reads up to `max` bytes from `offset`, so a file larger than one frame
// comes over in pieces. `size` lets the caller know when it has all of it.
func opReadFile(path string, max int64, offset uint64) (any, []byte, error) {
	if max <= 0 {
		max = defaultReadMax
	}
	if max > readChunkCap {
		max = readChunkCap
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	if st.IsDir() {
		return nil, nil, fmt.Errorf("%s is a directory", path)
	}
	size := st.Size()
	if int64(offset) >= size {
		return map[string]any{"size": size}, nil, nil
	}
	n := size - int64(offset)
	if n > max {
		n = max
	}
	buf := make([]byte, n)
	read, err := f.ReadAt(buf, int64(offset))
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, nil, err
	}
	return map[string]any{"size": size}, buf[:read], nil
}

// opReadTail returns the last `max` bytes as whole lines (the first is dropped when the window cut
// it), optionally only those containing one of `grep`, and optionally with each JSON line cut down
// to `fields` (dotted paths; a line that is not a JSON object is dropped). The projection is what
// keeps the Claude Code cache reading cheap: the gateway needs each entry's type, timestamp and
// usage from a window that is a megabyte of tool output, so only those few fields cross the network.
func opReadTail(path string, max int64, grep, fields []string) (any, []byte, error) {
	if max <= 0 {
		max = defaultReadMax
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	start := st.Size() - max
	if start < 0 {
		start = 0
	}
	buf := make([]byte, st.Size()-start)
	if _, err := f.ReadAt(buf, start); err != nil && !errors.Is(err, io.EOF) {
		return nil, nil, err
	}
	lines := bytes.Split(buf, []byte{'\n'})
	if start > 0 && len(lines) > 0 {
		lines = lines[1:]
	}
	if len(grep) > 0 {
		kept := lines[:0]
		for _, ln := range lines {
			for _, g := range grep {
				if bytes.Contains(ln, []byte(g)) {
					kept = append(kept, ln)
					break
				}
			}
		}
		lines = kept
	}
	if len(fields) > 0 {
		kept := lines[:0]
		for _, ln := range lines {
			if p := projectJSON(ln, fields); p != nil {
				kept = append(kept, p)
			}
		}
		lines = kept
	}
	out := bytes.Join(lines, []byte{'\n'})
	if len(out) > readChunkCap {
		out = out[len(out)-readChunkCap:]
	}
	return map[string]any{"size": st.Size(), "truncated": start > 0}, out, nil
}

// projectJSON keeps only `fields` (dotted paths) of one JSON object line; nil for anything else.
func projectJSON(line []byte, fields []string) []byte {
	var m map[string]any
	if json.Unmarshal(line, &m) != nil {
		return nil
	}
	out := map[string]any{}
	for _, f := range fields {
		copyPath(m, out, strings.Split(f, "."))
	}
	b, err := json.Marshal(out)
	if err != nil {
		return nil
	}
	return b
}

func copyPath(src, dst map[string]any, parts []string) {
	v, ok := src[parts[0]]
	if !ok {
		return
	}
	if len(parts) == 1 {
		dst[parts[0]] = v
		return
	}
	sub, ok := v.(map[string]any)
	if !ok {
		return
	}
	next, _ := dst[parts[0]].(map[string]any)
	if next == nil {
		next = map[string]any{}
	}
	copyPath(sub, next, parts[1:])
	if len(next) > 0 { // no empty objects for paths that were not there
		dst[parts[0]] = next
	}
}

// opWriteFile writes (or with `appendMode`, appends) one piece of a file, creating its directory
// owner-only. Inbound attachments are the user's files: nobody else on the host needs to read them.
func opWriteFile(path string, body []byte, mode uint32, appendMode bool) (any, []byte, error) {
	perm := fs.FileMode(0o600)
	if mode != 0 {
		perm = fs.FileMode(mode)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, nil, err
	}
	flags := os.O_CREATE | os.O_WRONLY
	if appendMode {
		flags |= os.O_APPEND
	} else {
		flags |= os.O_TRUNC
	}
	f, err := os.OpenFile(path, flags, perm)
	if err != nil {
		return nil, nil, err
	}
	if _, err := f.Write(body); err != nil {
		f.Close()
		return nil, nil, err
	}
	if err := f.Close(); err != nil {
		return nil, nil, err
	}
	return map[string]any{"path": path}, nil, nil
}

// opWriteFileAtomic replaces `path` with `body` in one step: written beside it under a temporary
// name, then renamed over it. For a file an agent may be reading at the moment it changes — the
// operator's instructions (daemon/instructions.ts), which a harness reads at startup — where
// opWriteFile's truncate-then-write would let a reader see an empty or half-written file. The
// rename also replaces a read-only file, which is what lets that one be kept read-only on the host.
// One frame only: a chunked append cannot be made atomic this way, so it is refused.
func opWriteFileAtomic(path string, body []byte, mode uint32, appendMode bool) (any, []byte, error) {
	if appendMode {
		return nil, nil, errors.New("an atomic write cannot append")
	}
	perm := fs.FileMode(0o600)
	if mode != 0 {
		perm = fs.FileMode(mode)
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, nil, err
	}
	f, err := os.CreateTemp(dir, "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return nil, nil, err
	}
	tmp := f.Name()
	fail := func(err error) (any, []byte, error) {
		f.Close()
		os.Remove(tmp)
		return nil, nil, err
	}
	if _, err := f.Write(body); err != nil {
		return fail(err)
	}
	if err := f.Chmod(perm); err != nil {
		return fail(err)
	}
	if err := f.Close(); err != nil {
		return fail(err)
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return nil, nil, err
	}
	return map[string]any{"path": path}, nil, nil
}

// ── the editor's writes ──────────────────────────────────────────────────────────────────────
//
// opWriteFile and opWriteFileAtomic are the gateway's own writes: they make a file owner-only and
// replace it, which is right for an attachment or an instructions file the gateway owns. Neither
// can edit the operator's file. opWriteFileAtomic changes the mode to 0600, its rename replaces a
// symlink with a regular file, and neither notices that someone else changed the file since the
// page read it. opEditWrite is the one write an editor may use, and all three differences are why
// it exists:
//
//   - it writes through a symlink to the file it points at (a workspace laid out as links into
//     mounted volumes is normal — workdir-scan.ts), and leaves the link alone;
//   - it keeps the file's permission bits, and a NEW file gets whatever the umask gives a plain
//     `open(…, 0666)` — never the 0600 that makes a source file unreadable to its own tooling;
//   - it takes the size and mtime the page last saw and refuses to overwrite a file that has
//     changed since, as a CONFLICT the page can put to the person rather than an error.
//
// The write itself is the same shape as opWriteFileAtomic: a temporary file in the same directory,
// fsynced, then renamed over the target, so a reader sees the old bytes or the new ones.

// opEditWrite replaces one file with `body`, if it is still what the caller last saw.
//
// A conflict is answered as `rpc-ok` with `ok: false` and what the file is now — not as an
// `rpc-err`. The gateway has to tell "someone else changed it" (a choice for the person: reload,
// overwrite, cancel) from "the write failed" (permission, disk full), and an error string cannot
// carry that distinction without both ends parsing prose.
//
// `force` is the person's answer to that choice: overwrite whatever is there. It skips the version
// check and nothing else — the link, the mode and the atomic replace still apply, because those are
// about not damaging the file, not about who wins the race.
//
// The check is advisory, not a CAS: a stat, a hash, the write and the fsync all happen before the
// rename, so a writer that lands in that window is overwritten. The hash is what makes the window
// as small as it can be without a lock — the file is hashed once before the temporary is written
// and once again immediately before the rename, which catches a same-size, same-mtime edit that
// the stat alone cannot see. What is left between that second hash and the rename is the window.
// The gateway offers reload / overwrite / cancel from this; it does not promise nobody can write
// between the check and the replace.
func opEditWrite(path string, body []byte, mtimeMs, size int64, wantSha string, expectMissing, force bool) (any, []byte, error) {
	target, err := resolveEditTarget(path)
	if err != nil {
		return nil, nil, err
	}
	st, err := os.Stat(target)
	exists := err == nil
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, nil, err
	}
	if exists && st.IsDir() {
		return nil, nil, fmt.Errorf("%s is a directory", path)
	}
	conflict := func(exists bool, size, mtimeMs int64) (any, []byte, error) {
		return map[string]any{"ok": false, "conflict": true, "exists": exists, "size": size, "mtimeMs": mtimeMs}, nil, nil
	}
	if expectMissing {
		if exists && !force {
			return conflict(true, st.Size(), st.ModTime().UnixMilli())
		}
	} else if !force {
		if !exists {
			return conflict(false, 0, 0)
		}
		if st.Size() != size || st.ModTime().UnixMilli() != mtimeMs {
			return conflict(true, st.Size(), st.ModTime().UnixMilli())
		}
		if wantSha != "" {
			got, err := fileSHA256(target)
			if err != nil {
				return nil, nil, err
			}
			if !strings.EqualFold(got, wantSha) {
				return conflict(true, st.Size(), st.ModTime().UnixMilli())
			}
		}
	}

	dir := filepath.Dir(target)
	if di, err := os.Stat(dir); err != nil || !di.IsDir() {
		return nil, nil, fmt.Errorf("%s is not a directory", dir)
	}
	f, tmp, err := createEditTemp(dir, filepath.Base(target))
	if err != nil {
		return nil, nil, err
	}
	fail := func(err error) (any, []byte, error) {
		f.Close()
		os.Remove(tmp)
		return nil, nil, err
	}
	if _, err := f.Write(body); err != nil {
		return fail(err)
	}
	// The mode the file already had, set explicitly: the temp file was created with the umask's
	// answer, which is only what a NEW file should keep. Chmod after writing and before the sync,
	// so the rename cannot publish a file whose mode is still on its way to disk.
	if exists {
		if err := f.Chmod(st.Mode().Perm()); err != nil {
			return fail(err)
		}
	}
	if err := f.Sync(); err != nil {
		return fail(err)
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return nil, nil, err
	}
	// Last look before the rename: the same size, mtime and hash the check above accepted. This
	// is what keeps the advisory window to the gap between here and the rename rather than the
	// whole write plus fsync.
	if !force {
		raced := false
		now, statErr := os.Stat(target)
		if exists {
			if statErr != nil || now.Size() != st.Size() || now.ModTime().UnixMilli() != st.ModTime().UnixMilli() {
				raced = true
			}
		} else if statErr == nil {
			raced = true
		}
		if !raced && exists && wantSha != "" {
			got, herr := fileSHA256(target)
			if herr != nil || !strings.EqualFold(got, wantSha) {
				raced = true
			}
		}
		if raced {
			os.Remove(tmp)
			again, statErr := os.Stat(target)
			if statErr != nil {
				return conflict(false, 0, 0)
			}
			return conflict(true, again.Size(), again.ModTime().UnixMilli())
		}
	}
	if err := os.Rename(tmp, target); err != nil {
		os.Remove(tmp)
		return nil, nil, err
	}
	after, err := os.Stat(target)
	if err != nil {
		return nil, nil, err
	}
	return map[string]any{"ok": true, "size": after.Size(), "mtimeMs": after.ModTime().UnixMilli()}, nil, nil
}

// createEditTemp makes an empty file beside the one about to be replaced. Its random suffix keeps
// two saves of the same file apart; the O_EXCL is what makes a collision an error rather than one
// writer silently truncating the other's temporary.
//
// The mode handed to OpenFile is 0666, not 0600, so the kernel applies the umask exactly as it
// would for any file the person creates — the caller chmods afterwards only when it is preserving
// an existing file's mode.
func createEditTemp(dir, base string) (*os.File, string, error) {
	var last error
	for i := 0; i < 10; i++ {
		var b [6]byte
		if _, err := rand.Read(b[:]); err != nil {
			return nil, "", err
		}
		name := filepath.Join(dir, "."+base+".tmp-"+hex.EncodeToString(b[:]))
		f, err := os.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o666)
		if err == nil {
			return f, name, nil
		}
		if !errors.Is(err, fs.ErrExist) {
			return nil, "", err
		}
		last = err
	}
	return nil, "", last
}

// resolveEditTarget follows a symlink to its target file (refusing a dangling link),
// returning path unchanged when it does not exist yet or is not a symlink.
func resolveEditTarget(path string) (string, error) {
	if st, err := os.Lstat(path); err == nil && st.Mode()&fs.ModeSymlink != 0 {
		return filepath.EvalSymlinks(path)
	} else if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return "", err
	}
	return path, nil
}

// createUploadTemp makes an exclusive hidden file beside a large upload's target with mode 0666 so
// the umask decides a new file's permissions; an existing file's mode is put back on commit.
func createUploadTemp(dir string) (*os.File, string, error) {
	var last error
	for i := 0; i < 10; i++ {
		var b [6]byte
		if _, err := rand.Read(b[:]); err != nil {
			return nil, "", err
		}
		name := filepath.Join(dir, ".fleetherd-upload-"+hex.EncodeToString(b[:]))
		f, err := os.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o666)
		if err == nil {
			return f, name, nil
		}
		if !errors.Is(err, fs.ErrExist) {
			return nil, "", err
		}
		last = err
	}
	return nil, "", last
}

type stagedUpload struct {
	mu        sync.Mutex
	path      string
	target    string
	tmp       string
	file      *os.File
	size      int64
	lastTouch time.Time
	closed    bool
}

func (u *stagedUpload) discard() {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.discardLocked()
}

func (u *stagedUpload) discardLocked() {
	if u.closed {
		return
	}
	u.closed = true
	if u.file != nil {
		_ = u.file.Close()
		u.file = nil
	}
	if u.tmp != "" {
		_ = os.Remove(u.tmp)
		u.tmp = ""
	}
}

// opStageWrite writes one chunk of a multi-frame edit/upload to a daemon-tracked temp file beside
// the resolved target. Tracked in d.uploads so resetAll (gateway crash/replace) and expireUploads
// (idle timeout) remove leftovers without touching concurrent active uploads.
func (d *daemon) opStageWrite(id, path string, offset uint64, body []byte) (any, []byte, error) {
	if id == "" {
		return nil, nil, errors.New("stageWrite needs an upload id")
	}
	if offset == 0 {
		target, err := resolveEditTarget(path)
		if err != nil {
			return nil, nil, err
		}
		if st, err := os.Stat(target); err == nil && st.IsDir() {
			return nil, nil, fmt.Errorf("%s is a directory", path)
		} else if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return nil, nil, err
		}
		dir := filepath.Dir(target)
		if di, err := os.Stat(dir); err != nil || !di.IsDir() {
			return nil, nil, fmt.Errorf("%s is not a directory", dir)
		}
		f, tmp, err := createUploadTemp(dir)
		if err != nil {
			return nil, nil, err
		}
		if len(body) > 0 {
			if _, err := f.Write(body); err != nil {
				f.Close()
				os.Remove(tmp)
				return nil, nil, err
			}
		}
		u := &stagedUpload{
			path:      path,
			target:    target,
			tmp:       tmp,
			file:      f,
			size:      int64(len(body)),
			lastTouch: time.Now(),
		}
		d.mu.Lock()
		if _, dup := d.uploads[id]; dup {
			d.mu.Unlock()
			u.discard()
			return nil, nil, fmt.Errorf("duplicate upload id %q", id)
		}
		d.uploads[id] = u
		d.mu.Unlock()
		return map[string]any{"size": u.size}, nil, nil
	}

	d.mu.Lock()
	u := d.uploads[id]
	d.mu.Unlock()
	if u == nil {
		return nil, nil, fmt.Errorf("unknown upload %q", id)
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.closed || u.file == nil {
		return nil, nil, fmt.Errorf("upload %q is closed", id)
	}
	if int64(offset) != u.size {
		return nil, nil, fmt.Errorf("upload %q offset %d does not match staged size %d", id, offset, u.size)
	}
	if len(body) > 0 {
		if _, err := u.file.Write(body); err != nil {
			return nil, nil, err
		}
		u.size += int64(len(body))
	}
	u.lastTouch = time.Now()
	return map[string]any{"size": u.size}, nil, nil
}

// opStageCommit finalizes a staged upload with the same symlink, permission, version-check, and
// atomic-rename rules as opEditWrite.
func (d *daemon) opStageCommit(id, path string, expectedBytes uint64, mtimeMs, size int64, wantSha string, expectMissing, force bool) (any, []byte, error) {
	if id == "" {
		return nil, nil, errors.New("stageCommit needs an upload id")
	}
	d.mu.Lock()
	u := d.uploads[id]
	delete(d.uploads, id)
	d.mu.Unlock()
	if u == nil {
		return nil, nil, fmt.Errorf("unknown upload %q", id)
	}
	u.mu.Lock()
	defer func() {
		u.discardLocked()
		u.mu.Unlock()
	}()
	if u.closed || u.file == nil {
		return nil, nil, fmt.Errorf("upload %q is closed", id)
	}
	if u.path != path {
		return nil, nil, fmt.Errorf("upload %q path mismatch", id)
	}
	if uint64(u.size) != expectedBytes {
		return nil, nil, fmt.Errorf("%d of %d bytes arrived", u.size, expectedBytes)
	}

	target, err := resolveEditTarget(path)
	if err != nil {
		return nil, nil, err
	}
	st, err := os.Stat(target)
	exists := err == nil
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, nil, err
	}
	if exists && st.IsDir() {
		return nil, nil, fmt.Errorf("%s is a directory", path)
	}
	conflict := func(exists bool, size, mtimeMs int64) (any, []byte, error) {
		return map[string]any{"ok": false, "conflict": true, "exists": exists, "size": size, "mtimeMs": mtimeMs}, nil, nil
	}
	if expectMissing {
		if exists && !force {
			return conflict(true, st.Size(), st.ModTime().UnixMilli())
		}
	} else if !force {
		if !exists {
			return conflict(false, 0, 0)
		}
		if st.Size() != size || st.ModTime().UnixMilli() != mtimeMs {
			return conflict(true, st.Size(), st.ModTime().UnixMilli())
		}
		if wantSha != "" {
			got, err := fileSHA256(target)
			if err != nil {
				return nil, nil, err
			}
			if !strings.EqualFold(got, wantSha) {
				return conflict(true, st.Size(), st.ModTime().UnixMilli())
			}
		}
	}
	if exists {
		if err := u.file.Chmod(st.Mode().Perm()); err != nil {
			return nil, nil, err
		}
	}
	if err := u.file.Sync(); err != nil {
		return nil, nil, err
	}
	if err := u.file.Close(); err != nil {
		u.file = nil
		return nil, nil, err
	}
	u.file = nil

	if !force {
		raced := false
		now, statErr := os.Stat(target)
		if exists {
			if statErr != nil || now.Size() != st.Size() || now.ModTime().UnixMilli() != st.ModTime().UnixMilli() {
				raced = true
			}
		} else if statErr == nil {
			raced = true
		}
		if !raced && exists && wantSha != "" {
			got, herr := fileSHA256(target)
			if herr != nil || !strings.EqualFold(got, wantSha) {
				raced = true
			}
		}
		if raced {
			again, statErr := os.Stat(target)
			if statErr != nil {
				return conflict(false, 0, 0)
			}
			return conflict(true, again.Size(), again.ModTime().UnixMilli())
		}
	}
	if err := os.Rename(u.tmp, target); err != nil {
		return nil, nil, err
	}
	u.tmp = ""
	u.closed = true
	after, err := os.Stat(target)
	if err != nil {
		return nil, nil, err
	}
	return map[string]any{"ok": true, "size": after.Size(), "mtimeMs": after.ModTime().UnixMilli()}, nil, nil
}

func (d *daemon) opStageAbort(id string) (any, []byte, error) {
	if id == "" {
		return nil, nil, errors.New("stageAbort needs an upload id")
	}
	d.mu.Lock()
	u := d.uploads[id]
	delete(d.uploads, id)
	d.mu.Unlock()
	if u == nil {
		return map[string]any{"removed": false}, nil, nil
	}
	u.discard()
	return map[string]any{"removed": true}, nil, nil
}

// opRename moves one entry within `owned`. Both ends must be strictly inside it: the page is
// allowed to reorganise a workspace, never to move a file out of one. A symlink is renamed as the
// link it is; its target is not touched.
func opRename(from, to, owned string) (any, []byte, error) {
	if owned == "" {
		return nil, nil, errors.New("rename needs the directory both paths must stay inside")
	}
	if !within(from, owned) || !within(to, owned) {
		return nil, nil, fmt.Errorf("refusing to rename %s to %s: not both under %s", from, to, owned)
	}
	if _, err := os.Lstat(from); err != nil {
		return nil, nil, err
	}
	if _, err := os.Lstat(to); err == nil {
		return nil, nil, fmt.Errorf("refusing to rename %s to %s: something is already there", from, to)
	} else if !errors.Is(err, fs.ErrNotExist) {
		return nil, nil, err
	}
	if err := os.Rename(from, to); err != nil {
		return nil, nil, err
	}
	return map[string]any{"path": to}, nil, nil
}

// opRemoveEntry deletes one file or one EMPTY directory. Not a tree: the editor's delete is the
// person's, and a directory with something in it is a question the page has not asked them.
// `os.Remove` is exactly that rule — it refuses a non-empty directory — so there is no second
// check to keep in step with it. That refusal is recognised by errno (ENOTEMPTY, or EEXIST on the
// BSDs) and answered as `{notEmpty: true}` rather than as an error. A symlink is removed as the
// link; its target is untouched.
func opRemoveEntry(path, owned string) (any, []byte, error) {
	if owned == "" {
		return nil, nil, errors.New("removeEntry needs the directory the path must stay inside")
	}
	if !within(path, owned) {
		return nil, nil, fmt.Errorf("refusing to remove %s: not under %s", path, owned)
	}
	if err := os.Remove(path); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return map[string]any{"removed": false, "path": path}, nil, nil
		}
		// A directory that still holds something is the person's next question, not a failure, so
		// it comes back as an answer. The errno is the test — never the message, which is the
		// platform's prose and would catch a path that merely has "not empty" in its name.
		if errors.Is(err, syscall.ENOTEMPTY) || errors.Is(err, syscall.EEXIST) {
			return map[string]any{"removed": false, "notEmpty": true, "path": path}, nil, nil
		}
		return nil, nil, err
	}
	return map[string]any{"removed": true, "path": path}, nil, nil
}

// under reports whether a symlink's destination lies inside `dir`. A relative destination is read
// against the link's own directory, as the kernel reads it. A link made before 3.0.0 names the
// directory by its old spelling (~/.talkcode/…, legacy.go), and is just as much ours.
func under(link, dest, dir string) bool {
	if !filepath.IsAbs(dest) {
		dest = filepath.Join(filepath.Dir(link), dest)
	}
	if twin := legacyTwin(dir); twin != "" && within(dest, twin) {
		return true
	}
	return within(dest, dir)
}

// within reports whether path lies strictly inside dir, as written.
func within(path, dir string) bool {
	return strings.HasPrefix(filepath.Clean(path), filepath.Clean(dir)+string(os.PathSeparator))
}

// opEnsureLink makes `link` a symlink to `target`, with the same rules as the gateway's local
// skill-link.ts — only where `requires` exists (the harness has been run here), never over a real
// file or directory (that is the operator's own copy), repointing a link that points elsewhere.
//
// With `owned`, a link is repointed only when it points inside that directory. The skill links have
// names nobody else uses (`fleetherd`, `super`); an instructions link sits at a harness's own global
// file (`~/.codex/AGENTS.md`), where a symlink is just as likely the operator's way of keeping their
// own file somewhere else — that one is theirs, and is reported as occupied like a real file.
func opEnsureLink(target, link, requires, owned string) (any, []byte, error) {
	result := func(outcome, detail string) (any, []byte, error) {
		return map[string]any{"outcome": outcome, "detail": detail, "link": link}, nil, nil
	}
	if requires != "" {
		if _, err := os.Stat(requires); err != nil {
			return result("skipped", requires+" does not exist")
		}
	}
	previous := ""
	if st, err := os.Lstat(link); err == nil {
		if st.Mode()&fs.ModeSymlink == 0 {
			if st.IsDir() {
				return result("occupied", "a directory")
			}
			return result("occupied", "a file")
		}
		previous, _ = os.Readlink(link)
		if previous == target {
			return result("current", "")
		}
		if owned != "" && !under(link, previous, owned) {
			return result("occupied", "a link to "+previous)
		}
		if err := os.Remove(link); err != nil {
			return result("failed", err.Error())
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return result("failed", err.Error())
	}
	if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
		return result("failed", err.Error())
	}
	if err := os.Symlink(target, link); err != nil {
		return result("failed", err.Error())
	}
	if previous != "" {
		return result("relinked", previous)
	}
	return result("linked", "")
}

// opRemoveLink takes back a link the gateway made: `link` is removed only if it is a symlink
// pointing inside `owned`. Anything else at that path — a real file, the operator's own link, or
// nothing — is left as it is and said so (`kept` / `absent`). An empty `owned` is refused rather
// than read as "anywhere": this deletes from directories the operator owns.
func opRemoveLink(link, owned string) (any, []byte, error) {
	result := func(outcome, detail string) (any, []byte, error) {
		return map[string]any{"outcome": outcome, "detail": detail, "link": link}, nil, nil
	}
	if owned == "" {
		return nil, nil, errors.New("removeLink needs the directory its links point into")
	}
	st, err := os.Lstat(link)
	if errors.Is(err, fs.ErrNotExist) {
		return result("absent", "")
	}
	if err != nil {
		return result("failed", err.Error())
	}
	if st.Mode()&fs.ModeSymlink == 0 {
		return result("kept", "not a link")
	}
	dest, err := os.Readlink(link)
	if err != nil {
		return result("failed", err.Error())
	}
	if !under(link, dest, owned) {
		return result("kept", "a link to "+dest)
	}
	if err := os.Remove(link); err != nil {
		return result("failed", err.Error())
	}
	return result("removed", dest)
}

// opRemovePath deletes one file or directory tree the gateway put on the host — a managed skill's
// copy, or a file that version no longer carries. It is the remote counterpart of the local
// delivery's prune, and it has the same limit: `path` must be strictly inside `owned`, and `owned`
// is the skill's own copy directory (or the skills root when the copy itself goes). An empty
// `owned` is refused rather than read as "anywhere": this deletes from the operator's home.
//
// The parent is resolved through symlinks before deleting, so a link planted inside the copy cannot
// turn `removePath` into a delete outside it. The path itself is not resolved: removing a symlink
// removes the link, never its target, which is what os.RemoveAll already does.
func opRemovePath(path, owned string) (any, []byte, error) {
	if owned == "" {
		return nil, nil, errors.New("removePath needs the directory the path must stay inside")
	}
	if !within(path, owned) {
		return nil, nil, fmt.Errorf("refusing to remove %s: not under %s", path, owned)
	}
	if _, err := os.Lstat(path); errors.Is(err, fs.ErrNotExist) {
		return map[string]any{"removed": false, "path": path}, nil, nil
	} else if err != nil {
		return nil, nil, err
	}
	rootStat, err := os.Lstat(owned)
	if err != nil {
		return nil, nil, err
	}
	if rootStat.Mode()&fs.ModeSymlink != 0 {
		return nil, nil, fmt.Errorf("refusing to remove %s: %s is a symlink", path, owned)
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(path))
	if err != nil {
		return nil, nil, err
	}
	root, err := filepath.EvalSymlinks(owned)
	if err != nil {
		return nil, nil, err
	}
	if parent != filepath.Clean(root) && !strings.HasPrefix(parent, filepath.Clean(root)+string(os.PathSeparator)) {
		return nil, nil, fmt.Errorf("refusing to remove %s: %s is outside %s", path, parent, owned)
	}
	if err := os.RemoveAll(path); err != nil {
		return nil, nil, err
	}
	return map[string]any{"removed": true, "path": path}, nil, nil
}

// opListFiles lists every file under `path`, relative and slash-separated, without following
// symlinks. The gateway uses it to prune a managed skill's copy after a version change: the files
// it no longer carries are the difference between this list and the version's own file set.
func opListFiles(path string) (any, []byte, error) {
	files := []string{}
	err := filepath.WalkDir(path, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return nil
			}
			return err
		}
		if p == path || d.IsDir() {
			return nil
		}
		rel, err := filepath.Rel(path, p)
		if err != nil {
			return err
		}
		files = append(files, filepath.ToSlash(rel))
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	return map[string]any{"files": files}, nil, nil
}

// opSweepSkillLinks removes dangling skill links in `dir` that point into this host's version
// directory (~/.fleetherd/remote/<version>/…; ~/.talkcode/remote/… for one made before 3.0.0). An
// upgrade deletes the old version directory, and a link into it is only repointed by a spawn of the
// harness it was made for — so one made for a harness the gateway has since stopped mapping keeps
// pointing at a path that is gone, and every agent of that harness runs without the skill. Nothing
// else is touched: a real directory, a file, or a link pointing anywhere outside those two belongs
// to the operator.
func opSweepSkillLinks(dir string) (any, []byte, error) {
	empty := map[string]any{"removed": []string{}}
	entries, err := os.ReadDir(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return empty, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	root := rootDir()
	legacyRoot := legacyTwin(root)
	removed := []string{}
	for _, e := range entries {
		if e.Type()&fs.ModeSymlink == 0 {
			continue
		}
		link := filepath.Join(dir, e.Name())
		target, err := os.Readlink(link)
		if err != nil {
			continue
		}
		if !filepath.IsAbs(target) {
			target = filepath.Join(dir, target)
		}
		if !within(target, root) && (legacyRoot == "" || !within(target, legacyRoot)) {
			continue
		}
		if _, err := os.Stat(target); err == nil {
			continue // still there: a link into the version the gateway is running
		}
		if err := os.Remove(link); err == nil {
			removed = append(removed, link)
		}
	}
	return map[string]any{"removed": removed}, nil, nil
}

// ── run ───────────────────────────────────────────────────────────────────────────────────────

type runResult struct {
	Code       *int   `json:"code"`
	Signal     string `json:"signal,omitempty"`
	TimedOut   bool   `json:"timedOut,omitempty"`
	Cancelled  bool   `json:"cancelled,omitempty"`
	Truncated  bool   `json:"truncated,omitempty"`
	SpawnError string `json:"spawnError,omitempty"`
	Stderr     string `json:"stderr,omitempty"`
}

// opRun runs a command to completion: `argv` directly, or `bash` as `bash -lc` — the gateway's own
// runner for preLaunch hooks, scheduled `--bash` tasks (shell-run.ts) and the automatic
// review's `agy -p`. Its own process group, killed whole (SIGTERM, then SIGKILL) on timeout or on
// an `rpc-cancel`. Output beyond `max` keeps its END, which is where a failing script says why.
// A non-empty request body is written to the child's stdin and then closed; an empty one leaves
// stdin at /dev/null. The review needs that: its prompt is a long NDJSON line, and one argv entry
// is capped at 128 KB (MAX_ARG_STRLEN).
func (d *daemon) opRun(ctx context.Context, h *Header, stdin []byte) (any, []byte, error) {
	argv := h.Argv
	if h.Bash != "" {
		argv = []string{"bash", "-lc", h.Bash}
	}
	if len(argv) == 0 {
		return nil, nil, errors.New("run: no command")
	}
	max := h.Max
	if max <= 0 {
		max = defaultRunMax
	}
	if max > runMaxCap {
		max = runMaxCap
	}
	env := d.agentEnv(h.Env, h.Unset)
	cwd := expandHome(h.Cwd)
	if cwd == "" {
		cwd = homeDir()
	}
	path, err := lookPathIn(argv[0], envGet(env, "PATH"), cwd)
	if err != nil {
		return runResult{SpawnError: err.Error()}, nil, nil
	}
	cmd := &exec.Cmd{Path: path, Args: argv, Env: env, Dir: cwd, SysProcAttr: groupAttr()}
	// The request's body, when there is one, is the child's stdin — how a one-shot `agy -p` gets a
	// prompt too long for a single argv entry (Linux caps one at 128 KB). An empty body leaves
	// stdin at /dev/null, which is what every other run wants.
	if len(stdin) > 0 {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	// Bounded wait for output after exit: a script that left `ssh -fN` or `foo &` running would
	// otherwise hold its pipes, and this answer, forever.
	cmd.WaitDelay = time.Second
	stdout := &ring{max: int(max)}
	stderr := &ring{max: 64 << 10}
	cmd.Stdout = stdout
	if h.Merge {
		cmd.Stderr = stdout
	} else {
		cmd.Stderr = stderr
	}
	if err := startLocked(cmd); err != nil {
		return runResult{SpawnError: err.Error()}, nil, nil
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()

	var timeout <-chan time.Time
	if h.TimeoutMs > 0 {
		t := time.NewTimer(time.Duration(h.TimeoutMs) * time.Millisecond)
		defer t.Stop()
		timeout = t.C
	}
	res := runResult{}
	select {
	case err = <-done:
	case <-timeout:
		res.TimedOut = true
		err = killGroupAndWait(cmd, done)
	case <-ctx.Done():
		res.Cancelled = true
		err = killGroupAndWait(cmd, done)
	}
	if ws, ok := cmd.ProcessState.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
		res.Signal = signalName(ws.Signal())
	} else if cmd.ProcessState != nil {
		res.Code = intPtr(cmd.ProcessState.ExitCode())
	}
	_ = err // the exit status above says everything Wait's error would
	res.Truncated = stdout.cut
	if !h.Merge {
		res.Stderr = strings.TrimSpace(string(stderr.bytes()))
	}
	return res, stdout.bytes(), nil
}

func groupAlive(pgid int) bool {
	return !errors.Is(syscall.Kill(-pgid, 0), syscall.ESRCH)
}

func killGroupAndWait(cmd *exec.Cmd, done <-chan error) error {
	pgid := cmd.Process.Pid
	deadline := time.Now().Add(killGrace)
	_ = syscall.Kill(-pgid, syscall.SIGTERM)
	var err error
	killed := false
	select {
	case err = <-done:
	case <-time.After(killGrace):
		killed = true
		_ = syscall.Kill(-pgid, syscall.SIGKILL)
		err = <-done
	}
	if !killed && groupAlive(pgid) {
		if wait := time.Until(deadline); wait > 0 {
			tick := time.NewTicker(20 * time.Millisecond)
			timer := time.NewTimer(wait)
		grace:
			for groupAlive(pgid) {
				select {
				case <-timer.C:
					break grace
				case <-tick.C:
				}
			}
			tick.Stop()
			timer.Stop()
		}
		if groupAlive(pgid) {
			_ = syscall.Kill(-pgid, syscall.SIGKILL)
		}
	}
	// Wait until the kernel has reaped every SIGKILLed member so no process in the group outlives the return.
	killDeadline := time.Now().Add(killGrace)
	for groupAlive(pgid) && time.Now().Before(killDeadline) {
		_ = syscall.Kill(-pgid, syscall.SIGKILL)
		time.Sleep(10 * time.Millisecond)
	}
	return err
}

// ring keeps the last `max` bytes written to it.
type ring struct {
	mu  sync.Mutex
	max int
	buf []byte
	cut bool
}

func (r *ring) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.buf = append(r.buf, p...)
	if over := len(r.buf) - r.max; over > 0 {
		r.buf = append([]byte(nil), r.buf[over:]...)
		r.cut = true
	}
	return len(p), nil
}

func (r *ring) bytes() []byte {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]byte(nil), r.buf...)
}
