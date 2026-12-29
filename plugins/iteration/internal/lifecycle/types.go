package lifecycle

import (
	"context"
	"errors"
	"io"
	"time"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
	"github.com/noir017/fleetherd/sdk/go/memory"

	"github.com/noir017/fleetherd/plugins/iteration/internal/domain"
	"github.com/noir017/fleetherd/plugins/iteration/internal/itermemory"
	"github.com/noir017/fleetherd/plugins/iteration/internal/scheduler"
	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
	"github.com/noir017/fleetherd/plugins/iteration/internal/worktree"
)

const DefaultConfirmationTTL = 15 * time.Minute

var (
	ErrHumanActorRequired   = errors.New("human actor required for iteration lifecycle control")
	ErrInvalidInput         = errors.New("invalid lifecycle input")
	ErrInvalidTransition    = errors.New("invalid iteration lifecycle transition")
	ErrIterationTerminated  = errors.New("iteration is terminated and cannot be resumed or modified")
	ErrConfirmationRequired = errors.New("human confirmation is required")
	ErrConfirmationInvalid  = errors.New("confirmation is invalid or already used")
	ErrConfirmationExpired  = errors.New("confirmation has expired")
	ErrAlreadyDeleted       = errors.New("iteration has already been deleted")
)

// TopicsClient abstracts gateway topics.manage operations needed for pause/resume/terminate.
type TopicsClient interface {
	GetTopic(ctx context.Context, params gatewayplugin.GetTopicParams) (gatewayplugin.GetTopicResult, error)
	ControlTopic(ctx context.Context, params gatewayplugin.ControlTopicParams) (gatewayplugin.ControlTopicResult, error)
	SendTopicMessage(ctx context.Context, params gatewayplugin.SendTopicMessageParams) (gatewayplugin.SendTopicMessageResult, error)
	SetTopicTools(ctx context.Context, params gatewayplugin.SetTopicToolsParams) (gatewayplugin.SetTopicToolsResult, error)
}

// TriggersClient abstracts gateway triggers.manage operations needed to stop triggers on terminate.
type TriggersClient interface {
	ListTriggers(ctx context.Context, params gatewayplugin.ListTriggersParams) (gatewayplugin.ListTriggersResult, error)
	DeleteTrigger(ctx context.Context, params gatewayplugin.MutateTriggerParams) (gatewayplugin.DeleteTriggerResult, error)
}

// GrantsClient abstracts gateway grants.scope revocation on terminate/delete.
type GrantsClient interface {
	RevokeScopeGrant(ctx context.Context, params gatewayplugin.RevokeScopeGrantParams) (gatewayplugin.RevokeScopeGrantResult, error)
}

// CardsClient abstracts optional gateway ui.cards confirmation cards.
type CardsClient interface {
	PostCard(ctx context.Context, params gatewayplugin.PostCardParams) (gatewayplugin.PostCardResult, error)
	UpdateCard(ctx context.Context, params gatewayplugin.UpdateCardParams) (gatewayplugin.GetCardResult, error)
	CloseCard(ctx context.Context, params gatewayplugin.CloseCardParams) (gatewayplugin.GetCardResult, error)
}

// WorktreeReclaimer abstracts C2 worktree listing and safe reclaim.
type WorktreeReclaimer interface {
	List(ctx context.Context, iterationID string) ([]store.TaskWorktree, error)
	Reclaim(ctx context.Context, in worktree.ReclaimInput) (store.TaskWorktree, error)
}

// MergeWorktreeCleaner abstracts C4d temporary merge worktree cleanup on terminate/delete.
type MergeWorktreeCleaner interface {
	CleanupIterationMergeWorktrees(ctx context.Context, iterationID string) int
}

// MemoryPurger abstracts C9b iteration memory purging on delete.
type MemoryPurger interface {
	PurgeIteration(ctx context.Context, req itermemory.PurgeIterationRequest) (*memory.PurgeSpaceResult, error)
}

// SchedulerWaker abstracts C3c scheduler waking on resume.
type SchedulerWaker interface {
	Wake(ctx context.Context, req scheduler.WakeRequest) (scheduler.WakeResult, error)
}

type Dependencies struct {
	Store     *store.Store
	Topics    TopicsClient
	Triggers  TriggersClient
	Grants    GrantsClient
	Cards     CardsClient
	Worktrees WorktreeReclaimer
	Landing   MergeWorktreeCleaner
	Memory    MemoryPurger
	Scheduler SchedulerWaker
	// Brief returns what the session under a topic key was asked to do, "" when that is not known.
	Brief func(ctx context.Context, topicKey string) string
	// Authorized reports whether the iteration has the person's permission to work; nil means it always has.
	Authorized func(ctx context.Context, iterationID string) bool
	Locale     func() string
	Logger     io.Writer
	Now        func() time.Time
}

// SideEffects counts every concrete external/state side effect performed by a lifecycle operation.
type SideEffects struct {
	TopicsPaused       int `json:"topicsPaused"`
	TopicsResumed      int `json:"topicsResumed"`
	ContinueMessages   int `json:"continueMessages"`
	TopicsTerminated   int `json:"topicsTerminated"`
	ToolsRevoked       int `json:"toolsRevoked"`
	TriggersDeleted    int `json:"triggersDeleted"`
	WorktreesReclaimed int `json:"worktreesReclaimed"`
	GrantsRevoked      int `json:"grantsRevoked"`
	ClaimsReleased     int `json:"claimsReleased"`
	TasksCancelled     int `json:"tasksCancelled"`
	MemoryPurged       int `json:"memoryPurged"`
	SchedulerWakes     int `json:"schedulerWakes"`
}

func (s *SideEffects) add(other SideEffects) {
	s.TopicsPaused += other.TopicsPaused
	s.TopicsResumed += other.TopicsResumed
	s.ContinueMessages += other.ContinueMessages
	s.TopicsTerminated += other.TopicsTerminated
	s.ToolsRevoked += other.ToolsRevoked
	s.TriggersDeleted += other.TriggersDeleted
	s.WorktreesReclaimed += other.WorktreesReclaimed
	s.GrantsRevoked += other.GrantsRevoked
	s.ClaimsReleased += other.ClaimsReleased
	s.TasksCancelled += other.TasksCancelled
	s.MemoryPurged += other.MemoryPurged
	s.SchedulerWakes += other.SchedulerWakes
}

type PauseRequest struct {
	IterationID string `json:"iterationId"`
	Actor       string `json:"actor"`
	Reason      string `json:"reason,omitempty"`
	OperationID string `json:"operationId,omitempty"`
	// AllowDelegatedPlugin is an internal-only flag (never accepted from JSON) set after
	// verifying a manage-level inter-plugin collaboration grant.
	AllowDelegatedPlugin bool `json:"-"`
}

type ResumeRequest struct {
	IterationID string `json:"iterationId"`
	Actor       string `json:"actor"`
	Reason      string `json:"reason,omitempty"`
	OperationID string `json:"operationId,omitempty"`
	// AllowDelegatedPlugin is an internal-only flag (never accepted from JSON) set after
	// verifying a manage-level inter-plugin collaboration grant and human-pause guards.
	AllowDelegatedPlugin bool `json:"-"`
}

type ConfirmRequest struct {
	IterationID string                   `json:"iterationId"`
	Action      store.ConfirmationAction `json:"action"`
	Actor       string                   `json:"actor"`
	Reason      string                   `json:"reason,omitempty"`
	TopicID     string                   `json:"topicId,omitempty"`
	TTLSeconds  int64                    `json:"ttlSeconds,omitempty"`
	OperationID string                   `json:"operationId,omitempty"`
}

type ConfirmationResult struct {
	Confirmation store.IterationConfirmation `json:"confirmation"`
	CardPosted   bool                        `json:"cardPosted"`
}

type TerminateRequest struct {
	IterationID    string `json:"iterationId"`
	Actor          string `json:"actor"`
	Reason         string `json:"reason,omitempty"`
	ConfirmationID string `json:"confirmationId"`
	Confirmed      bool   `json:"confirmed"`
	OperationID    string `json:"operationId,omitempty"`
}

type DeleteRequest struct {
	IterationID    string `json:"iterationId"`
	Actor          string `json:"actor"`
	Reason         string `json:"reason,omitempty"`
	ConfirmationID string `json:"confirmationId"`
	Confirmed      bool   `json:"confirmed"`
	OperationID    string `json:"operationId,omitempty"`
}

type SessionOutcome struct {
	TopicID     string                 `json:"topicId"`
	SessionKind store.PauseSessionKind `json:"sessionKind"`
	TaskID      string                 `json:"taskId"`
	Action      string                 `json:"action"`
	Detail      string                 `json:"detail,omitempty"`
}

type LifecycleResult struct {
	IterationID    string                      `json:"iterationId"`
	Status         domain.IterationStatus      `json:"status,omitempty"`
	Deleted        bool                        `json:"deleted,omitempty"`
	Changed        bool                        `json:"changed"`
	PauseID        string                      `json:"pauseId,omitempty"`
	ConfirmationID string                      `json:"confirmationId,omitempty"`
	SideEffects    SideEffects                 `json:"sideEffects"`
	Sessions       []SessionOutcome            `json:"sessions,omitempty"`
	Tombstone      *store.IterationTombstone   `json:"tombstone,omitempty"`
	PauseRecord    *store.IterationPauseRecord `json:"pauseRecord,omitempty"`
}

type LifecycleStatus struct {
	IterationID          string                        `json:"iterationId"`
	Exists               bool                          `json:"exists"`
	Status               domain.IterationStatus        `json:"status,omitempty"`
	ActivePause          *store.IterationPauseRecord   `json:"activePause,omitempty"`
	PauseSessions        []store.IterationPauseSession `json:"pauseSessions,omitempty"`
	PendingConfirmations []store.IterationConfirmation `json:"pendingConfirmations,omitempty"`
	Tombstone            *store.IterationTombstone     `json:"tombstone,omitempty"`
}

type StartupReconcileReport struct {
	TerminatedChecked int `json:"terminatedChecked"`
	ClaimsReleased    int `json:"claimsReleased"`
	SessionsStopped   int `json:"sessionsStopped"`
	WorktreesCleaned  int `json:"worktreesCleaned"`
}
