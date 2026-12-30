package recovery

import (
	"sort"
	"time"

	"github.com/noir017/fleetherd/plugins/iteration/internal/store"
)

// Last is where a failure ends up when nobody is left to try again.
type Last string

const (
	// LastWait: for an agent to come back, for as long as it takes. Asked again at the time it named, else at growing
	// intervals; it goes on by itself.
	LastWait Last = "wait"
	// LastRework: back to the worker up to 3 times, then the manager agent once, then the person (internal/rework).
	LastRework Last = "rework"
	// LastManager: the manager agent once, then the person. Another round of the same would be a fourth retry.
	LastManager Last = "manager"
	// LastPerson: put in front of the person at once. Nobody else can mend it.
	LastPerson Last = "person"
	// LastPermission: until the iteration has its permission again; then exactly this step is done.
	LastPermission Last = "permission"
)

// Plan says what follows one kind of failure. The steps are taken in order, each until it is used up.
type Plan struct {
	Retries  int  // a new session with the same agent, after a wait that doubles. With Benched, failures count per agent
	Soon     bool // ... without the wait: the trouble is that session's, not the agent's
	Handover bool // the next candidate who has not had this job yet, in the same directory
	Benched  bool // the agent is out for other jobs too, until its cooldown is over
	Last     Last
	Tell     bool          // while it waits, the person sees it as well: only they can mend it
	Rest     time.Duration // the longest wait between retries, when it is not the policy's
}

// plans is the one place that says what a failure leads to.
var plans = map[FailureClass]Plan{
	// The network, or a service that is down or overloaded.
	ClassTransient: {Retries: 3, Handover: true, Benched: true, Last: LastWait},
	// Not a sign of life until the gateway gave up on it, which takes ten minutes, or half an hour with a command open.
	ClassSilent: {Retries: 1, Handover: true, Benched: true, Last: LastWait},
	// The agent's program failed or said something nobody here knows: maybe temporary, maybe not. After so many failures
	// in a row the next job does not start with that agent either.
	ClassAgentError: {Retries: 3, Handover: true, Benched: true, Last: LastManager},
	// That session cannot go on (too long, lost, rejected as malformed).
	ClassSessionBroken: {Retries: 2, Soon: true, Handover: true, Last: LastManager},
	// Its turn ended and it had handed nothing in: a failed try, done over as one that was turned down.
	ClassNoResult: {Last: LastRework},
	// The agent itself reports that it could not do the job.
	ClassTaskFailed: {Last: LastRework},

	ClassAgentQuota:       {Handover: true, Benched: true, Last: LastWait},
	ClassAgentUnavailable: {Handover: true, Benched: true, Last: LastWait},
	ClassAgentSignedOut:   {Handover: true, Benched: true, Last: LastWait, Tell: true},

	// The person has taken the agent off the iteration. Nothing is wrong with it elsewhere.
	ClassAgentRemoved: {Handover: true, Last: LastWait},

	ClassNotAuthorized: {Last: LastPermission},
	// The machine or the setup: no git identity, a full disk, a directory or branch that is not there.
	ClassEnvironment: {Last: LastPerson},
	// The person's own no, or their stop.
	ClassPermission: {Last: LastPerson},
	ClassCancelled:  {Last: LastPerson},
	// ClassUnknownOutcome is looked into first (ReconcileUnknownOutcome) and then goes on as ClassTransient, or to the person.
	ClassUnknownOutcome: {Last: LastPerson},
}

// PlanFor returns the plan for a failure of one stage of a job. Rework and the manager agent are for the worker's part;
// a landing has no agent to hand it to.
func PlanFor(stage store.RecoveryStage, class FailureClass) Plan {
	p, ok := plans[class]
	if !ok {
		p = plans[ClassAgentError]
	}
	switch stage {
	case store.RecoveryStageReview:
		if class == ClassNoResult {
			p.Retries, p.Soon, p.Handover = 1, true, true
		}
		if p.Last == LastRework || p.Last == LastManager {
			p.Last = LastPerson
		}
	case store.RecoveryStageLand:
		p.Handover, p.Benched = false, false
		if p.Last != LastPermission {
			p.Last = LastPerson
		}
	}
	return p
}

// untilUnlocked is the plan for a merge that meets another git's lock: that one lets go by itself, sooner or later. It is
// tried for an hour (30 s, 1, 2 and 4 minutes, then every 5), and then left to the person like any other.
func (p Plan) untilUnlocked() Plan {
	p.Retries, p.Rest = 15, 5*time.Minute
	return p
}

// AllFailureClasses returns every FailureClass defined in the plans table, sorted by name.
func AllFailureClasses() []FailureClass {
	out := make([]FailureClass, 0, len(plans))
	for class := range plans {
		out = append(out, class)
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}
