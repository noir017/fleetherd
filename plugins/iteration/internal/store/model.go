package store

import "encoding/json"

const (
	StateCreating   = "creating"
	StateRunning    = "running"
	StateDraining   = "draining"
	StatePaused     = "paused"
	StateCompleted  = "completed"
	StateTerminated = "terminated"
)

const (
	PhaseWork      = "work"
	PhaseReview    = "review"
	PhaseAccept    = "accept"
	PhaseDeliver   = "deliver"
	PhaseDone      = "done"
	PhaseSkipped   = "skipped"
	PhaseCancelled = "cancelled"
)

// Run states, in the order a run goes through them; an ended run is collected, failed or cancelled.
const (
	RunPreparing  = "preparing"
	RunOpening    = "opening"
	RunSending    = "sending"
	RunWorking    = "working"
	RunCollecting = "collecting"
	RunCollected  = "collected"
	RunFailed     = "failed"
	RunCancelled  = "cancelled"
)

const (
	RoleWork   = "work"
	RoleReview = "review"
	RolePlan   = "plan"
)

type Candidate struct {
	Agent  string `json:"agent"`
	Host   string `json:"host,omitempty"`
	Model  string `json:"model,omitempty"`
	Effort string `json:"effort,omitempty"`
}

type Commands struct {
	Prepare []string `json:"prepare,omitempty"`
	Check   []string `json:"check,omitempty"`
	Post    []string `json:"post,omitempty"`
}

// Config is what a person chose for an iteration. Credentials and workspace handles never go in it.
type Config struct {
	Title        string      `json:"title"`
	Direction    string      `json:"direction,omitempty"`
	Method       string      `json:"method,omitempty"`
	Workspace    string      `json:"workspace"`
	Host         string      `json:"host"`
	Root         string      `json:"root"`
	TargetBranch string      `json:"targetBranch,omitempty"`
	Workers      []Candidate `json:"workers"`
	Reviewers    []Candidate `json:"reviewers,omitempty"`
	Manager      *Candidate  `json:"manager,omitempty"`
	Concurrency  int         `json:"concurrency"`
	Verification string      `json:"verification"`
	Acceptance   string      `json:"acceptance"`
	PlanReview   string      `json:"planReview"`
	ReworkLimit  int         `json:"reworkLimit"`
	Collab       string      `json:"collab"`
	Stop         string      `json:"stop"`
	Commands     Commands    `json:"commands,omitempty"`
	CreatedBy    string      `json:"createdBy,omitempty"`
}

type Iteration struct {
	ID          string `json:"id"`
	CreateKey   string `json:"-"`
	State       string `json:"state"`
	StateReason string `json:"stateReason,omitempty"`
	Revision    int64  `json:"revision"`
	Config      Config `json:"config"`
	GrantID     string `json:"grantId,omitempty"`
	BaselineOID string `json:"baselineOid,omitempty"`
	WakeAt      int64  `json:"wakeAt,omitempty"`
	CreatedAt   int64  `json:"createdAt"`
	UpdatedAt   int64  `json:"updatedAt"`
}

// ActorRef names who did something, as the gateway vouched for it.
type ActorRef struct {
	Kind  string `json:"kind"`
	ID    string `json:"id"`
	Agent string `json:"agent,omitempty"`
}

type TaskSpec struct {
	Title    string   `json:"title"`
	Body     string   `json:"body,omitempty"`
	Criteria string   `json:"criteria,omitempty"`
	Source   ActorRef `json:"source"`
	// Verify is the person's or the manager's choice for this task: require, waive, or "" to go by the setting.
	Verify string `json:"verify,omitempty"`
	// SelfAccept: the person takes this one in themselves.
	SelfAccept bool `json:"selfAccept,omitempty"`
}

type Task struct {
	IID        string   `json:"-"`
	ID         string   `json:"id"`
	Seq        int      `json:"seq"`
	SourceKey  string   `json:"-"`
	Spec       TaskSpec `json:"spec"`
	Priority   int      `json:"priority"`
	Position   int      `json:"position"`
	Approved   bool     `json:"approved"`
	Phase      string   `json:"phase"`
	WaitReason string   `json:"waitReason,omitempty"`
	WaitDetail string   `json:"waitDetail,omitempty"`
	WakeAt     int64    `json:"wakeAt,omitempty"`
	Revision   int      `json:"revision"`
	SpecRev    int      `json:"specRev"`
	OutputRev  int      `json:"outputRev,omitempty"`
	Reworks    int      `json:"reworks"`
	Needs      []string `json:"needs,omitempty"`
	CreatedAt  int64    `json:"createdAt"`
	UpdatedAt  int64    `json:"updatedAt"`
}

type RunInput struct {
	SpecRev   int       `json:"specRev"`
	Purpose   string    `json:"purpose"`
	Candidate Candidate `json:"candidate"`
	Host      string    `json:"host"`
	Cwd       string    `json:"cwd,omitempty"`
	Worktree  string    `json:"worktree,omitempty"`
	Branch    string    `json:"branch,omitempty"`
	BaseOID   string    `json:"baseOid,omitempty"`
	OutputRev int       `json:"outputRev,omitempty"`
}

type TurnFact struct {
	TurnID     string `json:"turnId,omitempty"`
	TurnSeq    int    `json:"turnSeq,omitempty"`
	Status     string `json:"status"`
	Background *int   `json:"background,omitempty"`
	StartedAt  int64  `json:"startedAt,omitempty"`
	EndedAt    int64  `json:"endedAt,omitempty"`
	Error      string `json:"error,omitempty"`
}

type RunResult struct {
	Last     *TurnFact `json:"last,omitempty"`
	FirstSeq int       `json:"firstSeq,omitempty"`
	Error    string    `json:"error,omitempty"`
}

type Run struct {
	ID        string    `json:"id"`
	IID       string    `json:"iid"`
	Task      string    `json:"task,omitempty"`
	Role      string    `json:"role"`
	Agent     string    `json:"agent"`
	TopicKey  string    `json:"topicKey"`
	TopicID   string    `json:"topicId,omitempty"`
	TurnID    string    `json:"turnId,omitempty"`
	TurnSeq   int       `json:"turnSeq,omitempty"`
	State     string    `json:"state"`
	Input     RunInput  `json:"input"`
	Result    RunResult `json:"result"`
	StartedAt int64     `json:"startedAt"`
	SentAt    int64     `json:"sentAt,omitempty"`
	EndedAt   int64     `json:"endedAt,omitempty"`
}

type ReplyFacts struct {
	Status  string `json:"status"`
	TopicID string `json:"topicId,omitempty"`
	TurnSeq int    `json:"turnSeq,omitempty"`
	Chars   int    `json:"chars"`
}

type GitFacts struct {
	Branch     string   `json:"branch"`
	Base       string   `json:"base"`
	Head       string   `json:"head"`
	Commits    int      `json:"commits"`
	Files      []string `json:"files,omitempty"`
	FilesTotal int      `json:"filesTotal"`
	Dirty      []string `json:"dirty,omitempty"`
	DirtyTotal int      `json:"dirtyTotal"`
}

// Manifest is what a run left behind: the reply and the work in its place. Gaps are facts a person or an agent
// has to weigh before it is taken in; the plugin does not judge them.
type Manifest struct {
	Reply ReplyFacts `json:"reply"`
	Git   *GitFacts  `json:"git,omitempty"`
	Gaps  []string   `json:"gaps,omitempty"`
}

type Verdict struct {
	Decision string   `json:"decision"`
	Basis    string   `json:"basis,omitempty"`
	By       ActorRef `json:"by"`
	Self     bool     `json:"self,omitempty"`
	At       int64    `json:"at"`
}

type Acceptance struct {
	By   ActorRef `json:"by"`
	Auto bool     `json:"auto,omitempty"`
	At   int64    `json:"at"`
}

type Delivery struct {
	Kind   string `json:"kind"`
	Target string `json:"target,omitempty"`
	From   string `json:"from,omitempty"`
	To     string `json:"to,omitempty"`
	Method string `json:"method,omitempty"`
	At     int64  `json:"at"`
}

type Output struct {
	IID        string      `json:"-"`
	Task       string      `json:"task"`
	Rev        int         `json:"rev"`
	RunID      string      `json:"runId"`
	SpecRev    int         `json:"specRev"`
	Manifest   Manifest    `json:"manifest"`
	Body       string      `json:"-"`
	Review     *Verdict    `json:"review,omitempty"`
	Acceptance *Acceptance `json:"acceptance,omitempty"`
	Delivery   *Delivery   `json:"delivery,omitempty"`
	CreatedAt  int64       `json:"createdAt"`
}

const (
	ActionReady   = "ready"
	ActionRunning = "running"
	ActionDone    = "done"
	ActionFailed  = "failed"
)

type Action struct {
	ID        string          `json:"id"`
	IID       string          `json:"iid"`
	Task      string          `json:"task,omitempty"`
	Kind      string          `json:"kind"`
	State     string          `json:"state"`
	Expected  json.RawMessage `json:"expected"`
	Request   json.RawMessage `json:"request"`
	Result    json.RawMessage `json:"result,omitempty"`
	Attempts  int             `json:"attempts"`
	DueAt     int64           `json:"dueAt,omitempty"`
	UpdatedAt int64           `json:"updatedAt"`
}

type HistoryEntry struct {
	Seq      int64           `json:"seq"`
	IID      string          `json:"iid,omitempty"`
	Task     string          `json:"task,omitempty"`
	EventKey string          `json:"-"`
	Actor    string          `json:"actor"`
	Kind     string          `json:"kind"`
	Detail   json.RawMessage `json:"detail"`
	At       int64           `json:"at"`
}
