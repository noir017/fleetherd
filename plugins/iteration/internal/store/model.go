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
	RunPaused     = "paused"
	RunCollecting = "collecting"
	RunCollected  = "collected"
	RunFailed     = "failed"
	RunCancelled  = "cancelled"
)

const (
	RoleWork    = "work"
	RoleReview  = "review"
	RoleManager = "manager"
	RoleLanding = "landing"
)

// Msg is something said to a person, as a code and its values; the page puts it in words. Values are strings and
// numbers only, a list joined into one string.
type Msg struct {
	Code   string         `json:"code"`
	Params map[string]any `json:"params,omitempty"`
}

// Set says whether there is anything said.
func (m *Msg) Set() bool { return m != nil && m.Code != "" }

type Candidate struct {
	Agent  string `json:"agent"`
	Host   string `json:"host,omitempty"`
	Model  string `json:"model,omitempty"`
	Effort string `json:"effort,omitempty"`
	// FollowUpPrefix is prepended verbatim to follow-up messages sent to an existing session for this candidate
	// (workers and reviewers only; ignored for the main agent).
	FollowUpPrefix string `json:"followUpPrefix,omitempty"`
}

// Manager is the iteration's main agent: who, what the person tells it each time it is woken, and when stage
// retrospectives or stuck-task wakes happen; 0 disables a periodic trigger.
type Manager struct {
	Candidate
	Instructions     string `json:"instructions"`
	WakeEveryMinutes int    `json:"wakeEveryMinutes,omitempty"`
	ReviewEveryTasks int    `json:"reviewEveryTasks,omitempty"`
	WakeOnStuck      *bool  `json:"wakeOnStuck,omitempty"`
}

// WakesOnStuck reports whether reaching the rework limit wakes the main agent (default true).
func (m *Manager) WakesOnStuck() bool {
	return m != nil && (m.WakeOnStuck == nil || *m.WakeOnStuck)
}

// Schedule adds a task, Text, each time Cron comes round.
type Schedule struct {
	Cron string `json:"cron"`
	Text string `json:"text"`
}

type Commands struct {
	Prepare []string `json:"prepare,omitempty"`
	Check   []string `json:"check,omitempty"`
	Post    []string `json:"post,omitempty"`
}

// TimeWindow is a daily allowed operating window in local time ("HH:MM").
// Cross-midnight windows (Start > End, e.g. 23:00–07:00) are supported.
type TimeWindow struct {
	Start string `json:"start"`
	End   string `json:"end"`
}

// Limits constrains when and how much an iteration may dispatch new work.
// All fields are optional; zero/nil means unlimited.
type Limits struct {
	Timezone        string      `json:"timezone,omitempty"`
	Window          *TimeWindow `json:"window,omitempty"`
	Deadline        int64       `json:"deadline,omitempty"`
	MaxTasks        int         `json:"maxTasks,omitempty"`
	DailyTokenLimit int64       `json:"dailyTokenLimit,omitempty"`
	QuotaReservePct int         `json:"quotaReservePct,omitempty"`
}

// Active reports whether any running limit is enabled.
func (l *Limits) Active() bool {
	if l == nil {
		return false
	}
	return l.Window != nil || l.Deadline > 0 || l.MaxTasks > 0 || l.DailyTokenLimit > 0 || l.QuotaReservePct > 0
}

// Config is what a person chose for an iteration. Credentials and workspace handles never go in it.
type Config struct {
	Title        string      `json:"title"`
	Direction    string      `json:"direction,omitempty"`
	GoalCriteria string      `json:"goalCriteria,omitempty"`
	Constraints  string      `json:"constraints,omitempty"`
	Method       string      `json:"method,omitempty"`
	Workspace    string      `json:"workspace"`
	Host         string      `json:"host"`
	Root         string      `json:"root"`
	TargetBranch string      `json:"targetBranch,omitempty"`
	Workers      []Candidate `json:"workers"`
	Reviewers    []Candidate `json:"reviewers,omitempty"`
	Manager      *Manager    `json:"manager,omitempty"`
	Schedules    []Schedule  `json:"schedules,omitempty"`
	Concurrency  int         `json:"concurrency"`
	Verification string      `json:"verification"`
	Acceptance   string      `json:"acceptance"`
	PlanReview   string      `json:"planReview"`
	ReworkLimit  int         `json:"reworkLimit"`
	Stop         string      `json:"stop"`
	Commands     Commands    `json:"commands,omitempty"`
	Limits       *Limits     `json:"limits,omitempty"`
	CreatedBy    string      `json:"createdBy,omitempty"`
	// ScheduleGen counts the changes to Schedules, so each change has them registered again.
	ScheduleGen int `json:"scheduleGen,omitempty"`
}

type Iteration struct {
	ID          string `json:"id"`
	CreateKey   string `json:"-"`
	State       string `json:"state"`
	StateReason *Msg   `json:"stateReason,omitempty"`
	Revision    int64  `json:"revision"`
	Config      Config `json:"config"`
	GrantID     string `json:"grantId,omitempty"`
	BaselineOID string `json:"baselineOid,omitempty"`
	MainTopicID string `json:"mainTopicId,omitempty"`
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
	Agent    string   `json:"agent,omitempty"`
	Model    string   `json:"model,omitempty"`
	Method   string   `json:"method,omitempty"`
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
	WaitDetail *Msg     `json:"waitDetail,omitempty"`
	WakeAt     int64    `json:"wakeAt,omitempty"`
	Revision   int      `json:"revision"`
	SpecRev    int      `json:"specRev"`
	OutputRev  int      `json:"outputRev,omitempty"`
	Reworks    int      `json:"reworks"`
	Needs      []string `json:"needs,omitempty"`
	CreatedAt  int64    `json:"createdAt"`
	UpdatedAt  int64    `json:"updatedAt"`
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
}

// Return is why a task went back to its executor: the version, who sent it back, and their words as they gave them.
type Return struct {
	Rev  int      `json:"rev"`
	By   ActorRef `json:"by"`
	Text string   `json:"text"`
}

// Conflict is a merge git could not make, recorded so an executor can resolve it without losing the scene.
type Conflict struct {
	Target   string   `json:"target"`
	TargetAt string   `json:"targetAt,omitempty"`
	Source   string   `json:"source,omitempty"`
	SourceAt string   `json:"sourceAt,omitempty"`
	Worktree string   `json:"worktree,omitempty"`
	Goal     string   `json:"goal,omitempty"`
	Files    []string `json:"files,omitempty"`
	Error    string   `json:"error,omitempty"`
	Fallback bool     `json:"fallback,omitempty"`
}

// CheckFailure records a pre-merge check command failure on a candidate commit, so an executor can fix the
// product defect without losing context.
type CheckFailure struct {
	Target    string `json:"target"`
	TargetAt  string `json:"targetAt,omitempty"`
	Source    string `json:"source,omitempty"`
	SourceAt  string `json:"sourceAt,omitempty"`
	Candidate string `json:"candidate,omitempty"`
	Worktree  string `json:"worktree,omitempty"`
	Goal      string `json:"goal,omitempty"`
	Command   string `json:"command"`
	Status    string `json:"status,omitempty"`
	ExitCode  *int   `json:"exitCode,omitempty"`
	Output    string `json:"output,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
	ExecID    string `json:"execId,omitempty"`
	Fallback  bool   `json:"fallback,omitempty"`
}

// CheckSummary records that pre-merge check commands passed on a candidate commit.
type CheckSummary struct {
	Candidate string `json:"candidate"`
	Count     int    `json:"count"`
}

type RunInput struct {
	SpecRev   int       `json:"specRev"`
	Purpose   string    `json:"purpose"`
	Candidate Candidate `json:"candidate"`
	Method    string    `json:"method,omitempty"`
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
	// Conflict is the merge conflict this run is asked to resolve.
	Conflict *Conflict `json:"conflict,omitempty"`
	// CheckFailure is the pre-merge check failure this run is asked to fix.
	CheckFailure *CheckFailure `json:"checkFailure,omitempty"`
	// Head is where a review run's checkout stands: the commit it looks at.
	Head  string   `json:"head,omitempty"`
	Tools []string `json:"tools,omitempty"`
	// Brief is where the whole message was written when it was too long to send.
	Brief string `json:"brief,omitempty"`
	// Failed is how the task's previous session ended, when this run takes over after it failed.
	Failed *Failed `json:"failed,omitempty"`
	// Wake is the primary reason the main agent was woken (start, done, stuck, retro_tasks or interval), and
	// WakeReasons lists all coalesced reasons when several triggers arrived together. Mark is the task list as it
	// stood when woken with every task done; Stuck lists rework-limit watermarks covered by this run; DoneCount is
	// the completed-task count when the run was created.
	Wake        string   `json:"wake,omitempty"`
	WakeReasons []string `json:"wakeReasons,omitempty"`
	Mark        string   `json:"mark,omitempty"`
	Stuck       []string `json:"stuck,omitempty"`
	DoneCount   int      `json:"doneCount,omitempty"`
	// GrantID is the grant the run was planned under; a change of settings that asks for a new one leaves it be.
	GrantID string `json:"grantId,omitempty"`
}

// Failed names the agent of a session that failed a task, and what it failed with.
type Failed struct {
	Agent       string `json:"agent"`
	Error       string `json:"error"`
	Unavailable bool   `json:"unavailable,omitempty"`
}

type TurnFact struct {
	TurnID        string `json:"turnId,omitempty"`
	TurnSeq       int    `json:"turnSeq,omitempty"`
	Status        string `json:"status"`
	Background    *int   `json:"background,omitempty"`
	StartedAt     int64  `json:"startedAt,omitempty"`
	EndedAt       int64  `json:"endedAt,omitempty"`
	Error         string `json:"error,omitempty"`
	FailureReason string `json:"failureReason,omitempty"`
	Tokens        *int64 `json:"tokens,omitempty"`
	TokensShort   bool   `json:"tokensShort,omitempty"`
}

// TurnUsageRecord is one deduplicated per-turn token usage record for an iteration.
// Tokens == nil means the gateway did not report token usage for this turn (unknown).
type TurnUsageRecord struct {
	IID         string
	TurnKey     string
	RunID       string
	TopicID     string
	TurnID      string
	TurnSeq     int
	Agent       string
	Role        string
	Tokens      *int64
	TokensShort bool
	At          int64
}

// UsageSummary aggregates deduplicated per-turn token usage over a time range.
type UsageSummary struct {
	KnownTokens  int64 `json:"knownTokens"`
	KnownTurns   int   `json:"knownTurns"`
	UnknownTurns int   `json:"unknownTurns"`
	TotalTurns   int   `json:"totalTurns"`
}

// Takeover records that a person or an agent has taken over one run's session. Stored independently of iteration pause
// and pause-now so only an explicit handback lifts it.
type Takeover struct {
	By          ActorRef `json:"by"`
	At          int64    `json:"at"`
	Reason      string   `json:"reason,omitempty"`
	TopicSynced bool     `json:"topicSynced,omitempty"`
	PriorTurnID string   `json:"priorTurnId,omitempty"`
}

type RunResult struct {
	Last        *TurnFact `json:"last,omitempty"`
	FirstSeq    int       `json:"firstSeq,omitempty"`
	Error       string    `json:"error,omitempty"`
	Unavailable bool      `json:"unavailable,omitempty"`
	// PausedAt is set while the run is paused by pause-now; Resumes counts how many times it has been resumed,
	// giving each pause/resume call its own operation id.
	PausedAt    int64 `json:"pausedAt,omitempty"`
	Resumes     int   `json:"resumes,omitempty"`
	TopicPaused bool  `json:"topicPaused,omitempty"`
	// Takeover is non-nil while this run's session is taken over; Takeovers counts how many times it has been taken
	// over, giving each takeover/handback gateway call its own operation id.
	Takeover  *Takeover `json:"takeover,omitempty"`
	Takeovers int       `json:"takeovers,omitempty"`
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
	Gaps      []string   `json:"gaps,omitempty"`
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
	Detail *Msg   `json:"detail,omitempty"`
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
	Conflict *Conflict `json:"conflict,omitempty"`
	CheckFailure *CheckFailure `json:"checkFailure,omitempty"`
	Check        *CheckSummary `json:"check,omitempty"`
	At       int64     `json:"at"`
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
