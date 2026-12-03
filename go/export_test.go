package verify

import "time"

func SetComputerTransferPollForTest(poll time.Duration) (restore func()) {
	previous := computerTransferPollInterval
	computerTransferPollInterval = poll
	return func() { computerTransferPollInterval = previous }
}

func SetComputerReleaseSettleForTest(wait, poll time.Duration) (restore func()) {
	previousWait, previousPoll := computerReleaseSettleWait, computerReleasePollInterval
	computerReleaseSettleWait, computerReleasePollInterval = wait, poll
	return func() { computerReleaseSettleWait, computerReleasePollInterval = previousWait, previousPoll }
}
