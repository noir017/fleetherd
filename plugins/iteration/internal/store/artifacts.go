package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
)

const (
	ArtifactKindFile      = "file"
	ArtifactKindDirectory = "directory"
	ArtifactKindGitCommit = "git_commit"
	ArtifactKindLink      = "link"

	ArtifactStatusVerified    = "verified"
	ArtifactStatusMissing     = "missing"
	ArtifactStatusReplaced    = "replaced"
	ArtifactStatusNeedsRepair = "needs_repair"
)

type TaskArtifact struct {
	RefID         string `json:"refId"`
	IterationID   string `json:"iterationId"`
	TaskID        string `json:"taskId"`
	AttemptNo     int    `json:"attemptNo"`
	Kind          string `json:"kind"`
	Title         string `json:"title,omitempty"`
	Host          string `json:"host,omitempty"`
	WorkspaceRoot string `json:"workspaceRoot,omitempty"`
	RelPath       string `json:"relPath,omitempty"`
	CommitSHA     string `json:"commitSha,omitempty"`
	LandedCommit   string `json:"landedCommit,omitempty"`
	LandedObjectID string `json:"landedObjectId,omitempty"`
	LinkURL       string `json:"linkUrl,omitempty"`
	Digest        string `json:"digest"`
	SizeBytes     int64  `json:"sizeBytes"`
	MtimeMs       int64  `json:"mtimeMs"`
	FileCount     int    `json:"fileCount"`
	Status        string `json:"status"`
	LastCheckNote string `json:"lastCheckNote,omitempty"`
	CreatedAt     int64  `json:"createdAt"`
	UpdatedAt     int64  `json:"updatedAt"`
	VerifiedAt    int64  `json:"verifiedAt,omitempty"`
}

func (s *Store) InsertArtifact(ctx context.Context, art TaskArtifact) (TaskArtifact, error) {
	now := s.now().UnixMilli()
	if art.CreatedAt == 0 {
		art.CreatedAt = now
	}
	art.UpdatedAt = now
	if art.VerifiedAt == 0 && art.Status == ArtifactStatusVerified {
		art.VerifiedAt = now
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO task_artifacts (
			ref_id, iteration_id, task_id, attempt_no, kind, title,
			host, workspace_root, rel_path, commit_sha, landed_commit, landed_object_id, link_url,
			digest, size_bytes, mtime_ms, file_count, status, last_check_note,
			created_at, updated_at, verified_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`,
		art.RefID, art.IterationID, art.TaskID, art.AttemptNo, art.Kind, art.Title,
		art.Host, art.WorkspaceRoot, art.RelPath, art.CommitSHA, art.LandedCommit, art.LandedObjectID, art.LinkURL,
		art.Digest, art.SizeBytes, art.MtimeMs, art.FileCount, art.Status, art.LastCheckNote,
		art.CreatedAt, art.UpdatedAt, art.VerifiedAt,
	)
	if err != nil {
		return TaskArtifact{}, fmt.Errorf("insert task_artifact: %w", err)
	}
	return art, nil
}

func (s *Store) GetArtifact(ctx context.Context, refID string) (TaskArtifact, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT ref_id, iteration_id, task_id, attempt_no, kind, title,
		       host, workspace_root, rel_path, commit_sha, landed_commit, landed_object_id, link_url,
		       digest, size_bytes, mtime_ms, file_count, status, last_check_note,
		       created_at, updated_at, verified_at
		FROM task_artifacts
		WHERE ref_id = ?
	`, refID)
	return scanArtifact(row)
}

func (s *Store) ListArtifacts(ctx context.Context, iterationID, taskID string) ([]TaskArtifact, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if taskID != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT ref_id, iteration_id, task_id, attempt_no, kind, title,
			       host, workspace_root, rel_path, commit_sha, landed_commit, landed_object_id, link_url,
			       digest, size_bytes, mtime_ms, file_count, status, last_check_note,
			       created_at, updated_at, verified_at
			FROM task_artifacts
			WHERE iteration_id = ? AND task_id = ?
			ORDER BY created_at ASC, ref_id ASC
		`, iterationID, taskID)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT ref_id, iteration_id, task_id, attempt_no, kind, title,
			       host, workspace_root, rel_path, commit_sha, landed_commit, landed_object_id, link_url,
			       digest, size_bytes, mtime_ms, file_count, status, last_check_note,
			       created_at, updated_at, verified_at
			FROM task_artifacts
			WHERE iteration_id = ?
			ORDER BY created_at ASC, ref_id ASC
		`, iterationID)
	}
	if err != nil {
		return nil, fmt.Errorf("list task_artifacts: %w", err)
	}
	defer rows.Close()

	out := make([]TaskArtifact, 0)
	for rows.Next() {
		art, err := scanArtifact(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, art)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate task_artifacts: %w", err)
	}
	return out, nil
}

func (s *Store) UpdateArtifactVerification(ctx context.Context, refID, status, note string) (TaskArtifact, error) {
	now := s.now().UnixMilli()
	res, err := s.db.ExecContext(ctx, `
		UPDATE task_artifacts
		SET status = ?, last_check_note = ?, updated_at = ?, verified_at = ?
		WHERE ref_id = ?
	`, status, note, now, now, refID)
	if err != nil {
		return TaskArtifact{}, fmt.Errorf("update artifact verification: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return TaskArtifact{}, fmt.Errorf("rows affected: %w", err)
	}
	if n == 0 {
		return TaskArtifact{}, domain.ErrNotFound
	}
	return s.GetArtifact(ctx, refID)
}

// RelocateArtifactToGitCommit updates an artifact to read from a landed git commit
// in the main repository without mutating commit_sha, rel_path, or digest.
func (s *Store) RelocateArtifactToGitCommit(
	ctx context.Context,
	refID, host, workspaceRoot, landedCommit, landedObjectID, status, note string,
) (TaskArtifact, error) {
	now := s.now().UnixMilli()
	res, err := s.db.ExecContext(ctx, `
		UPDATE task_artifacts
		SET host = CASE WHEN ? <> '' THEN ? ELSE host END,
		    workspace_root = ?,
		    landed_commit = ?,
		    landed_object_id = ?,
		    status = ?,
		    last_check_note = ?,
		    updated_at = ?,
		    verified_at = ?
		WHERE ref_id = ?
	`, host, host, workspaceRoot, landedCommit, landedObjectID, status, note, now, now, refID)
	if err != nil {
		return TaskArtifact{}, fmt.Errorf("relocate artifact to git commit: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return TaskArtifact{}, fmt.Errorf("rows affected: %w", err)
	}
	if n == 0 {
		return TaskArtifact{}, domain.ErrNotFound
	}
	return s.GetArtifact(ctx, refID)
}

// ListArtifactsForGitBackfill returns file, directory, and git_commit artifacts
// that have not yet been repointed to a landed git commit.
func (s *Store) ListArtifactsForGitBackfill(ctx context.Context, iterationID string) ([]TaskArtifact, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if iterationID != "" {
		rows, err = s.db.QueryContext(ctx, `
			SELECT ref_id, iteration_id, task_id, attempt_no, kind, title,
			       host, workspace_root, rel_path, commit_sha, landed_commit, landed_object_id, link_url,
			       digest, size_bytes, mtime_ms, file_count, status, last_check_note,
			       created_at, updated_at, verified_at
			FROM task_artifacts
			WHERE iteration_id = ?
			  AND kind IN ('file', 'directory', 'git_commit')
			  AND landed_commit = ''
			ORDER BY created_at ASC, ref_id ASC
		`, iterationID)
	} else {
		rows, err = s.db.QueryContext(ctx, `
			SELECT ref_id, iteration_id, task_id, attempt_no, kind, title,
			       host, workspace_root, rel_path, commit_sha, landed_commit, landed_object_id, link_url,
			       digest, size_bytes, mtime_ms, file_count, status, last_check_note,
			       created_at, updated_at, verified_at
			FROM task_artifacts
			WHERE kind IN ('file', 'directory', 'git_commit')
			  AND landed_commit = ''
			ORDER BY created_at ASC, ref_id ASC
		`)
	}
	if err != nil {
		return nil, fmt.Errorf("list task_artifacts for git backfill: %w", err)
	}
	defer rows.Close()

	out := make([]TaskArtifact, 0)
	for rows.Next() {
		art, err := scanArtifact(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, art)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate task_artifacts for git backfill: %w", err)
	}
	return out, nil
}

func scanArtifact(sc rowScanner) (TaskArtifact, error) {
	var art TaskArtifact
	err := sc.Scan(
		&art.RefID, &art.IterationID, &art.TaskID, &art.AttemptNo, &art.Kind, &art.Title,
		&art.Host, &art.WorkspaceRoot, &art.RelPath, &art.CommitSHA, &art.LandedCommit, &art.LandedObjectID, &art.LinkURL,
		&art.Digest, &art.SizeBytes, &art.MtimeMs, &art.FileCount, &art.Status, &art.LastCheckNote,
		&art.CreatedAt, &art.UpdatedAt, &art.VerifiedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return TaskArtifact{}, domain.ErrNotFound
	}
	if err != nil {
		return TaskArtifact{}, fmt.Errorf("scan task_artifact: %w", err)
	}
	return art, nil
}
