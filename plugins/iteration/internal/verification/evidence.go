package verification

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"sort"
	"strings"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// BuildArtifactSnapshot builds a deterministic sorted artifact version snapshot and its SHA-256 manifest hash.
func BuildArtifactSnapshot(items []store.TaskArtifact) ([]ArtifactSnapshotEntry, string, string) {
	entries := make([]ArtifactSnapshotEntry, 0, len(items))
	for _, a := range items {
		entries = append(entries, ArtifactSnapshotEntry{
			RefID:     a.RefID,
			Kind:      a.Kind,
			Title:     a.Title,
			RelPath:   a.RelPath,
			CommitSHA: a.CommitSHA,
			LinkURL:   a.LinkURL,
			Digest:    a.Digest,
			SizeBytes: a.SizeBytes,
			MtimeMs:   a.MtimeMs,
		})
	}
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].RefID < entries[j].RefID
	})
	rawJSON, _ := json.Marshal(entries)
	hash := ComputeManifestHash(entries)
	return entries, string(rawJSON), hash
}

// ComputeManifestHash hashes the identity and content digests of a sorted artifact snapshot.
func ComputeManifestHash(entries []ArtifactSnapshotEntry) string {
	sorted := make([]ArtifactSnapshotEntry, len(entries))
	copy(sorted, entries)
	sort.Slice(sorted, func(i, j int) bool {
		return sorted[i].RefID < sorted[j].RefID
	})
	h := sha256.New()
	for _, e := range sorted {
		_, _ = fmt.Fprintf(h, "%s|%s|%s|%s|%s|%s\n",
			e.RefID, e.Kind, e.Digest, e.CommitSHA, e.RelPath, e.LinkURL)
	}
	return hex.EncodeToString(h.Sum(nil))
}

// ValidateEvidence enforces that passing verdicts carry verifiable, anchored evidence.
func ValidateEvidence(verdict string, items []EvidenceItem, snapshot []ArtifactSnapshotEntry) error {
	snapshotByRef := make(map[string]ArtifactSnapshotEntry, len(snapshot))
	for _, e := range snapshot {
		snapshotByRef[e.RefID] = e
	}

	if verdict == "pass" && len(items) == 0 {
		return fmt.Errorf("%w: at least one verifiable evidence item is required to pass", ErrMissingEvidence)
	}

	for i, item := range items {
		kind := strings.TrimSpace(item.Kind)
		summary := strings.TrimSpace(item.Summary)
		if summary == "" {
			return fmt.Errorf("%w: evidence[%d].summary is required", ErrInvalidEvidence, i)
		}

		// If an artifactRef is mentioned on any evidence item, verify it belongs to this snapshot.
		if ref := strings.TrimSpace(item.ArtifactRef); ref != "" {
			snap, ok := snapshotByRef[ref]
			if !ok {
				return fmt.Errorf("%w: evidence[%d].artifactRef %q is not in the verified artifact snapshot", ErrInvalidEvidence, i, ref)
			}
			if dig := strings.TrimSpace(item.ArtifactDigest); dig != "" && dig != snap.Digest {
				return fmt.Errorf("%w: evidence[%d].artifactDigest %q does not match snapshot digest %q for %s",
					ErrStaleVerification, i, dig, snap.Digest, ref)
			}
		}

		switch kind {
		case "command", "test_result":
			if strings.TrimSpace(item.Command) == "" {
				return fmt.Errorf("%w: evidence[%d] (%s) requires a non-empty command", ErrInvalidEvidence, i, kind)
			}
			if verdict == "pass" && item.ExitCode != nil && *item.ExitCode != 0 {
				return fmt.Errorf("%w: evidence[%d] (%s) has non-zero exitCode %d for a passing verdict", ErrInvalidEvidence, i, kind, *item.ExitCode)
			}
		case "artifact_check":
			if strings.TrimSpace(item.ArtifactRef) == "" {
				return fmt.Errorf("%w: evidence[%d] (artifact_check) requires artifactRef", ErrInvalidEvidence, i)
			}
		case "file_excerpt":
			if strings.TrimSpace(item.Location) == "" {
				return fmt.Errorf("%w: evidence[%d] (file_excerpt) requires location", ErrInvalidEvidence, i)
			}
		case "link":
			u, err := url.Parse(strings.TrimSpace(item.LinkURL))
			if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
				return fmt.Errorf("%w: evidence[%d] (link) requires a valid http(s) linkUrl", ErrInvalidEvidence, i)
			}
		default:
			return fmt.Errorf("%w: evidence[%d] has unsupported kind %q", ErrInvalidEvidence, i, kind)
		}
	}
	return nil
}

func decodeArtifactSnapshot(raw string) []ArtifactSnapshotEntry {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var out []ArtifactSnapshotEntry
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return nil
	}
	return out
}

func decodeEvidenceItems(raw string) []EvidenceItem {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var out []EvidenceItem
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return nil
	}
	return out
}

func decodeStringSlice(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var out []string
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return nil
	}
	return out
}
