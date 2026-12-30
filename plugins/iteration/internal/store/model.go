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
	// SharedParallel lets several executors work at once in a shared directory; off, they take turns there.
	SharedParallel bool     `json:"sharedParallel,omitempty"`
	Verification   string   `json:"verification"`
	Acceptance     string   `json:"acceptance"`
	PlanReview     string   `json:"planReview"`
	ReworkLimit    int      `json:"reworkLimit"`
	Collab         string   `json:"collab"`
	Stop           string   `json:"stop"`
	Commands       Commands `json:"commands,omitempty"`
	CreatedBy      string   `json:"createdBy,omitempty"`
}

// Control is how an iteration is held: paused, and how; ended, and by whom; its grant taken back.
type Control struct {
	PausedBy *ActorRef `json:"pausedBy,omitempty"`
	// PauseNow: the sessions under way were stopped, not left to finish.
	PauseNow bool      `json:"pauseNow,omitempty"`
	PausedAt int64     `json:"pausedAt,omitempty"`
	EndedBy  *ActorRef `json:"endedBy,omitempty"`
	EndedAt  int64     `json:"endedAt,omitempty"`
	// Revoked is when the grant named in RevokedGrant was taken back; nothing that needs it is done until a new one.
	Revoked      int64  `json:"revoked,omitempty"`
	RevokedGrant string `json:"revokedGrant,omitempty"`
}

func (c Control) Pausing() bool { return c.PausedBy != nil }

type Iteration struct {
	ID          string  `json:"id"`
	CreateKey   string  `json:"-"`
	State       string  `json:"state"`
	StateReason string  `json:"stateReason,omitempty"`
	Revision    int64   `json:"revision"`
	Config      Config  `json:"config"`
	GrantID     string  `json:"grantId,omitempty"`
	BaselineOID string  `json:"baselineOid,omitempty"`
	WakeAt      int64   `json:"wakeAt,omitempty"`
	CreatedAt   int64   `json:"createdAt"`
	UpdatedAt   int64   `json:"updatedAt"`
	Control     Control `json:"control"`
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

// Hold is a person having a task to themselves: taken over on the page, or in its topic (Via "topic", with the
// topic's control status). Nothing automatic is done for the task while it is held.
type Hold struct {
	By     ActorRef `json:"by"`
	Via    string   `json:"via"`
	Status string   `json:"status,omitempty"`
	At     int64    `json:"at"`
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
	// WaitArgs are the facts of the wait, for the page to put into words.
	WaitArgs  map[string]any `json:"waitArgs,omitempty"`
	WakeAt    int64          `json:"wakeAt,omitempty"`
	Held      *Hold          `json:"held,omitempty"`
	Revision  int            `json:"revision"`
	SpecRev   int            `json:"specRev"`
	OutputRev int            `json:"outputRev,omitempty"`
	Reworks   int            `json:"reworks"`
	Needs     []string       `json:"needs,omitempty"`
	CreatedAt int64          `json:"createdAt"`
	UpdatedAt int64          `json:"updatedAt"`
}

// InputRef is a prerequisite's output a run was given.
type InputRef struct {
	Task  string `json:"task"`
	Rev   int    `json:"rev"`
	Title string `json:"title,omitempty"`
	// Head is the prerequisite's last commit, when it has commits; Files says what they change.
	Head  string `json:"head,omitempty"`
	Files string `json:"files,omitempty"`
	// Said is the start of what its executor replied; Note is where the whole reply was written when it is longer.
	Said string `json:"said,omitempty"`
	Note string `json:"note,omitempty"`
	// Place is where a prerequisite's files were saved, when it left files.
	Place string `json:"place,omitempty"`
}

// FileFact is one file of a directory: its path under that directory, size, modification time and, once copied, digest.
type FileFact struct {
	Path   string  `json:"path"`
	Size   int64   `json:"size"`
	Mtime  float64 `json:"mtime,omitempty"`
	SHA256 string  `json:"sha256,omitempty"`
	// Linked: too big to copy in one write, it was given a second name; it shares its bytes with the original until
	// that is deleted or replaced.
	Linked bool `json:"linked,omitempty"`
	// New: it was not there when the run began.
	New bool `json:"new,omitempty"`
}

// Return is why a task went back to its executor: the version, who sent it back, and their words as they gave them.
type Return struct {
	Rev  int      `json:"rev"`
	By   ActorRef `json:"by"`
	Text string   `json:"text"`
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
	// BaseFrom names the branch the base was read from: the target, or the iteration's fallback branch.
	BaseFrom string `json:"baseFrom,omitempty"`
	// OutputRev is the version a review run looks at.
	OutputRev int        `json:"outputRev,omitempty"`
	Inputs    []InputRef `json:"inputs,omitempty"`
	Return    *Return    `json:"return,omitempty"`
	// Head is where a review run's checkout stands: the commit it looks at.
	Head  string   `json:"head,omitempty"`
	Tools []string `json:"tools,omitempty"`
	// Brief is where the whole message was written when it was too long to send.
	Brief string `json:"brief,omitempty"`
	// Baseline is what was in a directory when the run began, for telling what it changed; BaselineDone says the
	// listing was taken, BaselineCut that it stopped short.
	Baseline     []FileFact `json:"baseline,omitempty"`
	BaselineDone bool       `json:"baselineDone,omitempty"`
	BaselineCut  bool       `json:"baselineCut,omitempty"`
	// After is the error the task's previous run ended with, when this one tries again.
	After string `json:"after,omitempty"`
	// Prev names the agent of the task's earlier session, when this run's agent is another.
	Prev string `json:"prev,omitempty"`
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
	// Paused: the plugin paused the session's topic; it is resumed before anything more is sent there.
	Paused bool `json:"paused,omitempty"`
	// Resume: its turn was cut off by a pause; once resumed, the session is told to carry on.
	Resume bool `json:"resume,omitempty"`
	// Recheck: handed back by a person; the topic is looked at before anything is sent.
	Recheck bool `json:"recheck,omitempty"`
	// Sends counts the messages sent in this run; every one after the first has an operation id of its own.
	Sends int `json:"sends,omitempty"`
	// Stopped says how the run ended when nobody failed: "topic_terminated", "ended", "skipped".
	Stopped string `json:"stopped,omitempty"`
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
	// Status is the gateway's: complete, empty, truncated or unavailable; "none" for a version read from the place
	// alone, with no turn.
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
	// Inspected names who had this version read from the task's place as it stood, rather than from a turn's end.
	Inspected *ActorRef  `json:"inspected,omitempty"`
	Reply     ReplyFacts `json:"reply"`
	Git       *GitFacts  `json:"git,omitempty"`
	Files     *FileFacts `json:"files,omitempty"`
	Gaps      []string   `json:"gaps,omitempty"`
}

// FileFacts is what a run changed in a directory: the files new or changed since it began, saved under Place, and
// the ones that went away. Dir is the directory they were found in.
type FileFacts struct {
	Dir          string     `json:"dir"`
	Place        string     `json:"place,omitempty"`
	Changed      []FileFact `json:"changed,omitempty"`
	ChangedTotal int        `json:"changedTotal"`
	Removed      []string   `json:"removed,omitempty"`
	RemovedTotal int        `json:"removedTotal,omitempty"`
}

type Verdict struct {
	Decision string   `json:"decision"`
	Basis    string   `json:"basis,omitempty"`
	By       ActorRef `json:"by"`
	Self     bool     `json:"self,omitempty"`
	// AskPerson is the verifier asking for the person to take this version in themselves.
	AskPerson bool  `json:"askPerson,omitempty"`
	At        int64 `json:"at"`
}

// Acceptance is a decision on one version: taken in, or sent back with the person's reason. Anyway marks a version
// taken in although review did not pass it; that review stays as it was.
type Acceptance struct {
	Decision string   `json:"decision"`
	By       ActorRef `json:"by"`
	Auto     bool     `json:"auto,omitempty"`
	Anyway   bool     `json:"anyway,omitempty"`
	Reason   string   `json:"reason,omitempty"`
	At       int64    `json:"at"`
}

const (
	Accepted = "accept"
	Rejected = "reject"
)

// Fallback is an output kept on the iteration's fallback branch because the target could not take it then.
type Fallback struct {
	Branch string `json:"branch"`
	Tip    string `json:"tip"`
	Reason string `json:"reason"`
	Detail string `json:"detail,omitempty"`
	// LandedTo is the target commit that has it, once it got there.
	LandedTo string `json:"landedTo,omitempty"`
	LandedAt int64  `json:"landedAt,omitempty"`
}

type Delivery struct {
	Kind     string    `json:"kind"`
	Target   string    `json:"target,omitempty"`
	From     string    `json:"from,omitempty"`
	To       string    `json:"to,omitempty"`
	Method   string    `json:"method,omitempty"`
	Fallback *Fallback `json:"fallback,omitempty"`
	// Place is where a version's files are kept: the saved copies, or for a shared directory the directory itself.
	Place string `json:"place,omitempty"`
	At    int64  `json:"at"`
}

// Pending says the output is taken in and kept, but not on the target yet.
func (d *Delivery) Pending() bool { return d != nil && d.Fallback != nil && d.Fallback.LandedTo == "" }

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
