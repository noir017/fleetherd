package domain

// Canonical grant purposes used across all iteration plugin session openings.
// Every manager operation (planning, exploration, rework intervention, retrospective)
// shares PurposeManager so startup grants cover all of them without extra confirmation cards.
const (
	PurposeWork    = "work"
	PurposeReview  = "review"
	PurposeManager = "plan"
)

// StartupGrantPurposes returns the canonical list of purposes requested in the
// iteration startup scope grant based on enabled roles/verification.
func StartupGrantPurposes(hasReview, hasManager bool) []string {
	purposes := []string{PurposeWork}
	if hasReview {
		purposes = append(purposes, PurposeReview)
	}
	if hasManager {
		purposes = append(purposes, PurposeManager)
	}
	return purposes
}
