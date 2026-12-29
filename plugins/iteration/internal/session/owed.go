package session

import "context"

// Owe puts down that the session under key was stopped by somebody who wants it to go on later: a pause, a takeover,
// "pause all". Its turn is lost and it hears its whole brief again when it goes on; until then a turn of it that ended
// says nothing about the job.
func (o *Opener) Owe(ctx context.Context, key string) error { return o.store.OweSessionBrief(ctx, key) }

// Owed reports whether the session under key still has to hear its brief again. Redeliver settles it.
func (o *Opener) Owed(ctx context.Context, key string) bool {
	rec, err := o.store.GetSessionOpening(ctx, key)
	return err == nil && rec.Owed
}
