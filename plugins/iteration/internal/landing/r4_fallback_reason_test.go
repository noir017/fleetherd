package landing

import (
	"errors"
	"testing"
)

func TestR4ClassifyCheckoutFFFailureSeparatesThreeReasons(t *testing.T) {
	wt := targetCheckout{AbsPath: "/repo", RelPath: "."}

	// 1. Overlapping local files -> overlap_files
	overlapStderr := "error: Your local changes to the following files would be overwritten by merge:\n\tREADME.md\nPlease commit your changes or stash them before you merge.\nAborting\n"
	inspOverlap := classifyCheckoutFFFailure(wt, "aaaa1111", "aaaa1111", nil, overlapStderr, "")
	if inspOverlap.Reason != BlockingReasonOverlapFiles {
		t.Fatalf("expected %s, got %s (%s)", BlockingReasonOverlapFiles, inspOverlap.Reason, inspOverlap.Detail)
	}
	if len(inspOverlap.BlockingFiles) != 1 || inspOverlap.BlockingFiles[0] != "README.md" {
		t.Fatalf("expected BlockingFiles=[README.md], got %v", inspOverlap.BlockingFiles)
	}

	// 2. Human continuously committing (target moved or non-ff stderr) -> target_branch_busy
	inspBusy := classifyCheckoutFFFailure(wt, "aaaa1111", "bbbb2222", nil, "fatal: Not possible to fast-forward, aborting.\n", "")
	if inspBusy.Reason != BlockingReasonTargetBranchBusy {
		t.Fatalf("expected %s when target moved, got %s (%s)", BlockingReasonTargetBranchBusy, inspBusy.Reason, inspBusy.Detail)
	}

	inspLock := classifyCheckoutFFFailure(wt, "aaaa1111", "aaaa1111", nil, "fatal: Unable to create '/repo/.git/index.lock': File exists.\n", "")
	if inspLock.Reason != BlockingReasonTargetBranchBusy {
		t.Fatalf("expected %s on index.lock contention, got %s (%s)", BlockingReasonTargetBranchBusy, inspLock.Reason, inspLock.Detail)
	}

	// 3. Grant / authorization error -> checkout_ff_not_granted
	inspDenied := classifyCheckoutFFFailure(wt, "aaaa1111", "aaaa1111", errors.New("scope grant does not permit git merge"), "", "")
	if inspDenied.Reason != BlockingReasonCheckoutFFDenied {
		t.Fatalf("expected %s on grant error, got %s (%s)", BlockingReasonCheckoutFFDenied, inspDenied.Reason, inspDenied.Detail)
	}
}
