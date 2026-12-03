package verify

import "time"

func SetComputerReleaseSettleForTest(wait, poll time.Duration) (restore func()) {
	previousWait, previousPoll := computerReleaseSettleWait, computerReleasePollInterval
	computerReleaseSettleWait, computerReleasePollInterval = wait, poll
	return func() { computerReleaseSettleWait, computerReleasePollInterval = previousWait, previousPoll }
}
