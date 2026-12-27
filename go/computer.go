package verify

import (
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const computerAvailability = "Mac computers need a current paid Revyl plan, and Linux computers are not generally available. Ask support@revyl.ai about access."

const macUpgradeRefusal = "Mac computers come with Pro, so Revyl refused this computer (computer_not_enabled, upgrade_required)."

var (
	offerMessagePattern = regexp.MustCompile(`^[^\x00-\x1f\x7f\x{85}\x{2028}\x{2029}]{1,160}$`)
	billingURLPattern   = regexp.MustCompile(`^https://[!-~]+$`)
)

func macUpgradeMessage(r response) string {
	var body struct {
		UnlocksWithCard bool            `json:"unlocks_with_card"`
		Offer           json.RawMessage `json:"offer"`
	}
	if json.Unmarshal(r.body, &body) != nil || !body.UnlocksWithCard {
		return ""
	}
	var offer struct {
		Message    string `json:"message"`
		BillingURL string `json:"billing_url"`
	}
	if json.Unmarshal(body.Offer, &offer) == nil && strings.TrimSpace(offer.Message) != "" && offerMessagePattern.MatchString(offer.Message) && billingURLPattern.MatchString(offer.BillingURL) {
		return macUpgradeRefusal + " " + offer.Message + ": " + offer.BillingURL
	}
	return macUpgradeRefusal + " Add a card in Revyl's billing settings to unlock them."
}

var computerRefusalNextSteps = map[Code]string{
	ErrAuthRejected:       "Check that REVYL_API_KEY is a current key and that its owner has the Member role or above in this computer's organization.",
	ErrSessionEnded:       "This computer has stopped; start a new computer to continue.",
	ErrNotFound:           "Check that the id is right and that REVYL_API_KEY belongs to the organization that started this computer.",
	ErrActionUncertain:    "The request may have taken effect. Verify will not repeat it; check the computer's state before you do.",
	ErrInvalidArgument:    "Check the call's arguments against the docs; if they match, update Verify to the latest version.",
	ErrSessionStartFailed: "Start a new computer.",
	ErrSessionBusy:        "The computer is busy with other work; try again once it finishes.",
	ErrAPI:                "Try again; if it keeps failing, send this message to support@revyl.ai.",
}

const maxComputerOutput = 1048576
const computerObservationTimeout = 310 * time.Second

const (
	computerStartPollInterval = 2 * time.Second
	// Revyl answers this read of a starting computer once it is active or ends, or after 10 seconds. A backend without
	// it answers at once, so the start loop still waits out computerStartPollInterval between reads.
	computerStartWaitQuery = "?wait_seconds=10"
)

const (
	maxComputerWrite    = 65536
	maxComputerTransfer = 1 << 30
)

var (
	computerTransferWait         = 10 * time.Minute
	computerTransferPollInterval = 2 * time.Second
)

var computerTransferErrors = map[string]struct {
	code Code
	why  string
}{
	"not_found":       {ErrNotFound, "nothing exists at that path in the computer's workspace"},
	"access_denied":   {ErrAccessDenied, "the computer refused access to that path"},
	"not_a_file":      {ErrAccessDenied, "that path is not a regular file"},
	"write_failed":    {ErrAccessDenied, "the computer could not write that path; check the path and free space"},
	"too_large":       {ErrInvalidArgument, fmt.Sprintf("the file is larger than %d bytes", maxComputerTransfer)},
	"transfer_failed": {ErrAPI, "the computer could not reach Revyl's storage, and the file was left as it was; it is safe to try again"},
	"size_mismatch":   {ErrAPI, "the bytes that arrived did not match the file's size, and the file was left as it was; it is safe to try again"},
	"timed_out":       {ErrTimeout, "the copy took longer than 5 minutes inside the computer"},
}

type computerTransfer struct {
	TransferID  string  `json:"transfer_id"`
	Direction   string  `json:"direction"`
	State       string  `json:"state"`
	SizeBytes   *int64  `json:"size_bytes"`
	ErrorCode   *string `json:"error_code"`
	DownloadURL *string `json:"download_url"`
}

var (
	computerReleaseSettleWait   = time.Minute
	computerReleasePollInterval = time.Second
)

type OperationOptions struct{ Timeout time.Duration }

type ExecOptions struct {
	Timeout time.Duration
	Stdin   []byte
	Check   *bool
}

type ExecResult struct {
	ExitCode int
	Stdout   string
	Stderr   string
	// OutputTruncated is true when Revyl kept only the first 1 MiB of stdout and stderr combined.
	OutputTruncated bool
	// StdoutByteCount and StderrByteCount are the bytes the command wrote to each stream, including any Revyl didn't keep, when Revyl says.
	StdoutByteCount *int64
	StderrByteCount *int64
}

type FileStat struct {
	Kind string
	Size int64
}

type ComputerProcess struct {
	ID       string
	State    string
	ExitCode *int
}

type ComputerRecording struct {
	URL       string
	Duration  *time.Duration
	StartedAt *time.Time
}

// ComputerInferenceReadiness is whether a Mac computer opened with Inference has its own vision model answering.
type ComputerInferenceReadiness string

const (
	InferenceReady       ComputerInferenceReadiness = "ready"
	InferenceUnavailable ComputerInferenceReadiness = "unavailable"
	InferenceUnknown     ComputerInferenceReadiness = "unknown"
)

// Inference is, on a Mac computer opened with Inference set to true, whether its own vision model answered when Verify
// last read the computer's report (at Open, Attach and OpenPersistent, and on each Report): InferenceReady answers now,
// InferenceUnavailable doesn't, InferenceUnknown can't be told yet. It is empty on every other session.
func (s *Session) Inference() ComputerInferenceReadiness {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.inference {
		return ""
	}
	if s.inferenceReadiness == "" {
		return InferenceUnknown
	}
	return s.inferenceReadiness
}

var startFailureCode = regexp.MustCompile(`^[a-z0-9_]{1,64}$`)

// startFailureReason is Revyl's failure_reason for a computer start when it is a plain code, or "".
func startFailureReason(reason string) string {
	if startFailureCode.MatchString(reason) {
		return reason
	}
	return ""
}

// startFailureDetail is the state a computer start ended in, with Revyl's reason and, for no_host and device_limit, why.
func startFailureDetail(state, code string) string {
	switch code {
	case "":
		return state
	case "no_host":
		return state + ": no_host; the unclaimed start expired after 120 seconds without a free host"
	case "device_limit":
		return state + ": device_limit; queued work or the concurrency limit prevented the start"
	}
	return state + ": " + code
}

type computerReport struct {
	ID             string          `json:"computer_session_id"`
	OS             string          `json:"os"`
	State          string          `json:"state"`
	Release        string          `json:"release"`
	FailureReason  string          `json:"failure_reason"`
	ExpiresAt      *time.Time      `json:"expires_at"`
	SessionProfile json.RawMessage `json:"session_profile"`
	Inference      string          `json:"inference"`
}

type processHandle struct {
	SessionID string `json:"computer_session_id"`
	ID        string `json:"handle_id"`
}

type computerResult struct {
	Kind        string  `json:"kind"`
	ExitCode    *int    `json:"exit_code"`
	Stdout      string  `json:"stdout"`
	Stderr      string  `json:"stderr"`
	Truncated   *bool   `json:"output_truncated"`
	StdoutBytes *int64  `json:"stdout_byte_count"`
	StderrBytes *int64  `json:"stderr_byte_count"`
	Data        *string `json:"data"`
	ByteCount   *int    `json:"byte_count"`
	FileKind    string  `json:"file_kind"`
	Size        *int64  `json:"size_bytes"`
	Termination string  `json:"termination"`
	Processes   *[]struct {
		Handle   processHandle `json:"handle"`
		State    string        `json:"state"`
		ExitCode *int          `json:"exit_code"`
	} `json:"processes"`
}

func invalidComputerResponse() error {
	return failure(ErrAPI, "Revyl returned an invalid computer response.")
}

func startComputer(ctx context.Context, c *client, viewer string, target Target, options OpenOptions, profile *sessionProfilePlan) (*Session, error) {
	id, err := newUUID()
	if err != nil {
		return nil, failure(ErrAPI, "Could not generate a computer session ID.")
	}
	lifetime, stop := context.WithCancel(context.Background())
	s := &Session{client: c, id: id, platform: target.Platform, viewer: viewer + "/sessions/" + url.PathEscape(id) + "?kind=computer", viewerBase: viewer, lifetime: lifetime, stopLifetime: stop, log: options.Log, stepTimeout: options.StepTimeout, profile: profile, startTimeout: target.StartTimeout, inference: target.Inference != nil && *target.Inference}
	s.logLine("starting " + string(s.platform) + " computer " + s.viewer)
	computerOS := "macos"
	if target.Platform == Linux {
		computerOS = "linux"
	}
	createAcknowledged := false
	err = func() error {
		request := map[string]any{"computer_session_id": id, "os": computerOS}
		if target.Timeout != 0 {
			request["timeout_seconds"] = int64(target.Timeout / time.Second)
		}
		if s.inference {
			request["inference"] = true
		}
		profile.addTo(request)
		r, err := withRepositoryRetry(ctx, func() (response, error) { return s.computerRequest(ctx, "POST", "", request) })
		if err != nil {
			return err
		}
		createAcknowledged = true
		var plan *sessionProfilePlan
		if profile != nil && profile.name != "" {
			plan = profile
		}
		for first := true; ; first = false {
			report, err := s.readComputerReport(r)
			if err != nil {
				return err
			}
			var reported *reportedProfile
			if plan != nil {
				reported = reportedSessionProfile(report.SessionProfile)
				if first {
					if notice := missingBranchNotice(reported, plan); notice != "" {
						s.logLine(notice)
					}
					s.logLine("waiting for session profile " + plan.name)
				}
				if reported != nil && reported.status == "failed" {
					return profileFailedError(reported, plan, s.viewer)
				}
			}
			if report.State == "active" && plan != nil && reported == nil {
				return profileNotReportedError(s.platform, s.viewer)
			}
			if report.State == "active" && (plan == nil || reported.status == "succeeded") {
				s.computerScreenReadyUntil = time.Now().Add(30 * time.Second)
				if report.ExpiresAt != nil {
					s.expiresAt = *report.ExpiresAt
				}
				return nil
			}
			if report.State != "starting" && report.State != "active" {
				code := startFailureReason(report.FailureReason)
				reason := startFailureDetail(report.State, code)
				fix := ""
				if code != "" && code != "no_host" && code != "device_limit" {
					fix = " It is safe to try again: Open starts a new computer."
				}
				return failure(ErrSessionStartFailed, fmt.Sprintf("The %s computer ended before it was ready (%s).%s See %s", s.platform, reason, fix, s.viewer))
			}
			r, err = s.readStartingComputer(ctx, report.State)
			if err != nil {
				return err
			}
		}
	}()
	if err == nil {
		s.logLine("ready")
		return s, nil
	}
	var typed *Error
	refused := !createAcknowledged && (errors.Is(err, ErrAuthRejected) || errors.Is(err, ErrEdgeBlocked) || errors.Is(err, ErrNotAvailableOnPlatform) || errors.Is(err, ErrInvalidArgument) || errors.Is(err, ErrComputerLimit) || errors.Is(err, ErrConfigInvalid) || errors.As(err, &typed) && typed.Reason == ReasonRepositoryUnavailable)
	if refused || errors.Is(err, ErrSessionProfileFailed) {
		stop()
	} else {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), computerObservationTimeout)
		defer cancel()
		_ = s.Close(cleanup)
	}
	if ctx.Err() != nil {
		return nil, &Error{Code: ErrTimeout, Message: fmt.Sprintf("The %s computer was not ready within %d ms. A possible cause is that no computer host could be assigned. %s Inspect %s", s.platform, target.StartTimeout.Milliseconds(), computerAvailability, s.viewer), Cause: ctx.Err()}
	}
	return nil, err
}

func (s *Session) logLine(message string) {
	if s.log != nil {
		s.log(string(s.platform) + ": " + message)
	}
}

const (
	recordingWait = 15 * time.Minute
	recordingPoll = 5 * time.Second
)

const computerScreenCalls = "For the screen, use Screenshot, Tap with a Point or an Element, Type with an Element, TypeFocused with Clear set to false, and PressKey; for commands, use Exec."

const computerNoModel = "Validation and Extract on a computer run on the vision model of the Mac it runs on, so open it with " + macInferenceOpen + ". A persistent computer gets the model only when it is created: verify.OpenPersistent(ctx, newName, verify.OpenPersistentOptions{Inference: true})."

func (s *Session) computerAgentUnavailable(method string) error {
	return failure(ErrNotAvailableOnPlatform, method+" is not available on computers. "+computerScreenCalls+" See "+s.viewer)
}

func (s *Session) computerStep(ctx context.Context, kind, text string, timeout time.Duration, ownModel bool) (StepResult, error) {
	if err := s.assertComputerOpen(); err != nil {
		return StepResult{}, err
	}
	name := "Validation"
	if kind == "extract" {
		name = "Extract"
	}
	if strings.TrimSpace(text) == "" || textLength(text) > 2000 {
		return StepResult{}, failure(ErrInvalidArgument, name+" on a computer takes a description of 1 to 2000 characters.")
	}
	if ownModel {
		return StepResult{}, failure(ErrNotAvailableOnPlatform, "Your own model runs steps on browsers and devices, not on computers. Leave out WithModel, WithCustomModel and WithAgent; "+name+" on a Mac runs on the Mac's own vision model.")
	}
	if timeout == 0 {
		timeout = s.stepTimeout
	}
	if timeout < time.Second {
		return StepResult{}, failure(ErrInvalidArgument, "Step timeout must be at least one second.")
	}
	if s.platform != Mac {
		return StepResult{}, &Error{Code: ErrNotAvailableOnPlatform, Reason: ReasonStepEngineUnavailable, Message: name + " is not available on Linux computers: " + computerNoModel + " " + computerScreenCalls}
	}
	description := strings.TrimSpace(text)
	started := time.Now()
	stepCtx, cancel := s.computerContext(ctx, started.Add(timeout))
	defer cancel()
	r, err := s.computerRequestTimeout(stepCtx, "POST", "/steps", map[string]string{"step_type": kind, "description": description}, timeout)
	if err != nil {
		if openErr := s.assertComputerOpen(); openErr != nil {
			return StepResult{}, openErr
		}
		if ctx.Err() == nil && stepCtx.Err() != nil {
			return StepResult{}, &Error{Code: ErrTimeout, Message: fmt.Sprintf("The %s did not finish within %d ms: \"%s\". Pass a larger Timeout. See %s", kind, timeout.Milliseconds(), description, s.viewer), Cause: err}
		}
		return StepResult{}, err
	}
	var raw struct {
		StepType   string  `json:"step_type"`
		Status     string  `json:"status"`
		Reason     *string `json:"status_reason"`
		Validation *bool   `json:"validation_result"`
		Extracted  *struct {
			Information *string `json:"information"`
		} `json:"extracted_data"`
		Engine string `json:"engine"`
	}
	if decode(r, &raw) != nil || raw.StepType != kind || (raw.Status != "passed" && raw.Status != "failed" && raw.Status != "uncertain") || (raw.Engine != "local" && raw.Engine != "hosted") {
		return StepResult{}, invalidComputerResponse()
	}
	reason := ""
	if raw.Reason != nil {
		reason = *raw.Reason
	}
	var value *string
	if raw.Extracted != nil {
		value = raw.Extracted.Information
	}
	if raw.Status == "uncertain" || (kind == "validation" && raw.Validation == nil) || (kind == "extract" && (raw.Status != "passed" || value == nil)) {
		if kind == "validation" {
			return StepResult{}, failure(ErrStepFailed, "Validation did not reach a verdict: \""+description+"\". "+reasonPrefix(reason)+"The Mac's model wasn't sure; describe one thing that is visible on the screen now. See "+s.viewer)
		}
		return StepResult{}, failure(ErrStepFailed, "Extract read nothing: \""+description+"\". "+reasonPrefix(reason)+"Describe one value that is on the screen now, such as \"the version number in the About window\". See "+s.viewer)
	}
	result := StepResult{Type: kind, Text: description, Passed: kind == "extract" || *raw.Validation, Reason: reason, Duration: time.Since(started), Engine: raw.Engine}
	if kind == "extract" {
		result.Value = *value
	}
	return result, nil
}

func computerLocateUnavailable() error {
	return failure(ErrNotAvailableOnPlatform, "Locate isn't available on computers, because Revyl can't find a point there without clicking it. Tap with a verify.Element clicks a description and returns the point it clicked; to choose the point yourself, read it off Screenshot and pass it to Tap(ctx, verify.Point{X: x, Y: y}).")
}

var computerKeys = map[Key]string{
	KeyEnter: "Return", KeyBackspace: "BackSpace", KeyTab: "Tab", KeyEscape: "Escape", KeyDelete: "Delete", KeySpace: "space",
	KeyArrowUp: "Up", KeyArrowDown: "Down", KeyArrowLeft: "Left", KeyArrowRight: "Right", KeyHome: "Home", KeyEnd: "End",
	KeyPageUp: "Page_Up", KeyPageDown: "Page_Down",
}

func (s *Session) computerAction(ctx context.Context, action map[string]any, timeout time.Duration) (response, error) {
	if err := s.assertComputerOpen(); err != nil {
		return response{}, err
	}
	ctx, cancel := s.observationContext(ctx)
	defer cancel()
	ctx, cancelAction := context.WithTimeout(ctx, timeout)
	defer cancelAction()
	deadline := time.Now().Add(30 * time.Second)
	for {
		r, err := s.computerRequestTimeout(ctx, "POST", "/screen/actions", map[string]any{"action": action, "screenshot": false}, timeout)
		if err != nil || r.status != 409 {
			return r, err
		}
		wait := time.Second
		if seconds, err := strconv.ParseFloat(strings.TrimSpace(r.retryAfter), 64); err == nil && seconds > 0 && !math.IsInf(seconds, 0) {
			wait = time.Duration(min(seconds, 60) * float64(time.Second))
		}
		seconds, plural := int(math.Ceil(wait.Seconds())), "s"
		if seconds == 1 {
			plural = ""
		}
		starting := responseFailure(r, ErrSessionBusy, fmt.Sprintf("Nothing happened: the computer's screen is still starting (screen_starting). Try again in %d second%s. See %s", seconds, plural, s.viewer))
		if !time.Now().Add(wait).Before(deadline) {
			return response{}, starting
		}
		if err := pause(ctx, wait); err != nil {
			if openErr := s.assertComputerOpen(); openErr != nil {
				return response{}, openErr
			}
			return response{}, starting
		}
		if err := s.assertComputerOpen(); err != nil {
			return response{}, err
		}
	}
}

func (s *Session) computerTap(ctx context.Context, at Location) (Point, error) {
	at, err := checkLocation(at)
	if err != nil {
		return Point{}, err
	}
	point, ok := at.(Point)
	if !ok {
		return s.computerTapTarget(ctx, string(at.(Element)))
	}
	r, err := s.computerAction(ctx, map[string]any{"action": "click", "x": point.X, "y": point.Y}, 30*time.Second)
	if err != nil {
		var typed *Error
		if errors.As(err, &typed) && typed.Code == ErrInvalidArgument && typed.HTTPStatus == 422 {
			return Point{}, &Error{Code: ErrInvalidArgument, Reason: typed.Reason, HTTPStatus: 422, Message: fmt.Sprintf("Nothing was clicked: the computer refused a click at (%d, %d). That happens when the point is no longer on its screen, for example after its display size changed. Take a new Screenshot and pick the point from it. See %s", point.X, point.Y, s.viewer), Cause: err}
		}
		return Point{}, err
	}
	if r.status == 422 {
		where := "Use a point inside the image Screenshot returns."
		if size, err := s.computerScreenSize(ctx); err == nil {
			where = fmt.Sprintf("x is 0 to %d and y is 0 to %d, in pixels of the image Screenshot returns.", size.Width-1, size.Height-1)
		}
		return Point{}, failure(ErrInvalidArgument, fmt.Sprintf("Nothing was clicked: (%d, %d) is outside the screen. %s", point.X, point.Y, where))
	}
	return point, nil
}

func (s *Session) computerTapTarget(ctx context.Context, target string) (Point, error) {
	r, err := s.computerAction(ctx, map[string]any{"action": "click", "target": target}, 90*time.Second)
	if err != nil {
		var typed *Error
		if errors.As(err, &typed) && typed.Code == ErrInvalidArgument && typed.HTTPStatus == 422 {
			return Point{}, &Error{Code: ErrNotAvailableOnPlatform, Message: "Nothing was clicked: this Revyl backend can't click a described target on a computer yet (invalid_request). Read the point off Screenshot and pass it to Tap(ctx, verify.Point{X: x, Y: y}). See " + s.viewer, HTTPStatus: 422, Cause: err}
		}
		return Point{}, err
	}
	var result struct {
		Point *struct {
			X *int `json:"x"`
			Y *int `json:"y"`
		} `json:"point"`
	}
	if decode(r, &result) != nil || result.Point == nil || result.Point.X == nil || result.Point.Y == nil || *result.Point.X < 0 || *result.Point.Y < 0 {
		return Point{}, failure(ErrActionUncertain, "Revyl answered the described click without the point it clicked, so where it landed is unknown. Take a Screenshot to check. See "+s.viewer)
	}
	return Point{X: *result.Point.X, Y: *result.Point.Y}, nil
}

func (s *Session) computerType(ctx context.Context, at Location, text string, clearFirst bool) (Point, error) {
	if !utf8.ValidString(text) || textLength(text) > 16384 {
		return Point{}, failure(ErrInvalidArgument, "Type takes UTF-8 text of at most 16384 characters.")
	}
	for index, character := range text {
		if (character < 0x20 && character != '\n' && character != '\t') || (character >= 0x7f && character <= 0x9f) {
			return Point{}, failure(ErrInvalidArgument, fmt.Sprintf("Nothing was typed: Type on a computer takes newline and tab but no other control characters, and the text has one at index %d. Use PressKey for keys such as KeyEscape.", textLength(text[:index])))
		}
	}
	point, err := s.computerTap(ctx, at)
	if err != nil {
		return Point{}, err
	}
	if clearFirst {
		selectAll := ModifierMeta
		if s.platform != Mac {
			selectAll = ModifierCtrl
		}
		if err := s.computerPressKey(ctx, Key("a"), []KeyOptions{{Modifiers: []KeyModifier{selectAll}}}); err != nil {
			return Point{}, err
		}
		if text == "" {
			if err := s.computerPressKey(ctx, KeyBackspace, nil); err != nil {
				return Point{}, err
			}
		}
	}
	keep := false
	return point, s.computerTypeFocused(ctx, text, []TypeOptions{{Clear: &keep}})
}

func (s *Session) computerTypeFocused(ctx context.Context, text string, options []TypeOptions) error {
	if len(options) > 1 {
		return failure(ErrInvalidArgument, "TypeFocused accepts at most one options value.")
	}
	if len(options) == 0 || options[0].Clear == nil || *options[0].Clear {
		return failure(ErrInvalidArgument, "On a computer, TypeFocused can't clear the field first, so set Clear to false to type at the cursor: clear := false; session.TypeFocused(ctx, text, verify.TypeOptions{Clear: &clear}). To replace text, select it first, for example with session.PressKey(ctx, verify.Key(\"a\"), verify.KeyOptions{Modifiers: []verify.KeyModifier{verify.ModifierMeta}}) (Command+A on a Mac computer).")
	}
	if !utf8.ValidString(text) || textLength(text) > 16384 {
		return failure(ErrInvalidArgument, "TypeFocused takes UTF-8 text of at most 16384 characters.")
	}
	for index, character := range text {
		if (character < 0x20 && character != '\n' && character != '\t') || (character >= 0x7f && character <= 0x9f) {
			return failure(ErrInvalidArgument, fmt.Sprintf("Nothing was typed: TypeFocused on a computer takes newline and tab but no other control characters, and the text has one at index %d. Use PressKey for keys such as KeyEscape.", textLength(text[:index])))
		}
	}
	var chunks []string
	start, runes := 0, 0
	for index, character := range text {
		if runes == 500 || index+utf8.RuneLen(character)-start > 1500 {
			chunks = append(chunks, text[start:index])
			start, runes = index, 0
		}
		runes++
	}
	if start < len(text) {
		chunks = append(chunks, text[start:])
	}
	total, typed := utf8.RuneCountInString(text), 0
	for _, part := range chunks {
		if _, err := s.computerAction(ctx, map[string]any{"action": "type", "text": part}, 30*time.Second); err != nil {
			var typedErr *Error
			if len(chunks) == 1 || !errors.As(err, &typedErr) {
				return err
			}
			done := fmt.Sprintf("typed the first %d of %d characters; the next %d", typed, total, utf8.RuneCountInString(part))
			sent := "were not typed"
			if typed == 0 {
				done = fmt.Sprintf("typed nothing: the first %d of %d", utf8.RuneCountInString(part), total)
			}
			if typedErr.Code == ErrActionUncertain {
				sent = "may have been typed"
				if typed == 0 {
					done = fmt.Sprintf("typed nothing for certain: the first %d of %d", utf8.RuneCountInString(part), total)
				}
			}
			return &Error{Code: typedErr.Code, Reason: typedErr.Reason, HTTPStatus: typedErr.HTTPStatus, Message: fmt.Sprintf("TypeFocused %s characters %s, and nothing after them was. %s", done, sent, typedErr.Message), Cause: err}
		}
		typed += utf8.RuneCountInString(part)
	}
	return nil
}

func (s *Session) computerPressKey(ctx context.Context, key Key, options []KeyOptions) error {
	if len(options) > 1 {
		return failure(ErrInvalidArgument, "PressKey accepts at most one options value.")
	}
	var modifiers []KeyModifier
	if len(options) == 1 {
		modifiers = options[0].Modifiers
	}
	if err := checkKey(Web, key, modifiers); err != nil {
		return err
	}
	var keys []string
	for _, modifier := range modifiers {
		name := string(modifier)
		if modifier == ModifierMeta {
			name = "cmd"
		}
		if !slices.Contains(keys, name) {
			keys = append(keys, name)
		}
	}
	name, named := computerKeys[key]
	if !named {
		name = string(key)
	}
	_, err := s.computerAction(ctx, map[string]any{"action": "key", "keys": strings.Join(append(keys, name), "+")}, 30*time.Second)
	return err
}

func (s *Session) computerScreenSize(ctx context.Context) (Size, error) {
	data, err := s.computerScreenshot(ctx)
	if err != nil {
		return Size{}, err
	}
	return Size{Width: int(binary.BigEndian.Uint32(data[16:20])), Height: int(binary.BigEndian.Uint32(data[20:24]))}, nil
}

func (s *Session) assertComputerOpen() error {
	if !s.platform.computer() {
		return failure(ErrNotAvailableOnPlatform, "This operation runs on computer targets, not web or mobile sessions.")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closeDone != nil {
		return failure(ErrSessionEnded, "The computer was closed.")
	}
	if !s.expiresAt.IsZero() && !time.Now().Before(s.expiresAt) {
		return failure(ErrSessionEnded, "The computer lifetime has expired. See "+s.viewer)
	}
	return nil
}

func (s *Session) readStartingComputer(ctx context.Context, state string) (response, error) {
	if state != "starting" {
		if err := pause(ctx, computerStartPollInterval); err != nil {
			return response{}, err
		}
		return s.computerRequest(ctx, "GET", "/report", nil)
	}
	askedAt := time.Now()
	r, err := s.computerRequest(ctx, "GET", computerStartWaitQuery, nil)
	if err != nil {
		return r, err
	}
	var answer struct {
		State string `json:"state"`
	}
	if decode(r, &answer) == nil && answer.State == "starting" {
		err = pause(ctx, computerStartPollInterval-time.Since(askedAt))
	}
	return r, err
}

func (s *Session) readComputerReport(r response) (computerReport, error) {
	var report computerReport
	if decode(r, &report) != nil || report.ID != s.id {
		return report, invalidComputerResponse()
	}
	switch report.State {
	case "starting", "active", "closing", "stopped", "failed", "owner_lost":
		switch readiness := ComputerInferenceReadiness(report.Inference); readiness {
		case InferenceReady, InferenceUnavailable, InferenceUnknown:
			s.mu.Lock()
			s.inference, s.inferenceReadiness = true, readiness
			s.mu.Unlock()
		}
		return report, nil
	default:
		return report, invalidComputerResponse()
	}
}

func (s *Session) computerRequest(ctx context.Context, method, suffix string, body any) (response, error) {
	timeout := 30 * time.Second
	if suffix == "/stop" || strings.HasPrefix(suffix, "/operations") {
		timeout = computerObservationTimeout
	}
	return s.computerRequestTimeout(ctx, method, suffix, body, timeout)
}

func (s *Session) computerRequestTimeout(ctx context.Context, method, suffix string, body any, timeout time.Duration) (response, error) {
	path := "/api/v1/computer-runs"
	if suffix != "" {
		path += "/" + s.id + suffix
	}
	var r response
	var err error
	var profileDeadline time.Time
	for attempt := 0; ; attempt++ {
		r, err = s.client.send(ctx, method, path, body, method == "GET" && suffix != "/screen/screenshot", timeout, false)
		if err != nil || !isProfileRunning(r) {
			break
		}
		if profileDeadline.IsZero() {
			startTimeout := s.startTimeout
			if startTimeout == 0 {
				startTimeout = 10 * time.Minute
			}
			profileDeadline = time.Now().Add(startTimeout)
			if caller, ok := ctx.Value(callerContextKey{}).(context.Context); ok {
				ctx = caller
			}
			var cancel context.CancelFunc
			ctx, cancel = s.computerContext(ctx, profileDeadline)
			defer cancel()
		}
		wait := 5 * time.Second
		if attempt < 3 {
			wait = time.Second << attempt
		}
		if time.Now().Add(wait).After(profileDeadline) || ctx.Err() != nil || pause(ctx, wait) != nil {
			name := ""
			if s.profile != nil && s.profile.name != "" {
				name = " " + s.profile.name
			}
			return r, &Error{Code: ErrTimeout, HTTPStatus: 409, Message: fmt.Sprintf("The %s computer's session profile%s is still running, so Revyl refused this call without running it (session_profile_running), and Verify stopped waiting at its timeout. Wait for the profile to finish, then try again. See %s", s.platform, name, s.viewer)}
		}
	}
	if isOrganizationRefusal(err) {
		return r, err
	}
	if err != nil {
		var typed *Error
		cause := err
		if errors.As(err, &typed) {
			cause = typed.Cause
		}
		if suffix == "/screen/actions" {
			return r, &Error{Code: ErrActionUncertain, Message: "The screen action may have happened: Revyl's answer never arrived. Verify will not repeat it; take a Screenshot to check before you do. See " + s.viewer, Cause: cause}
		}
		if method == "POST" || strings.HasPrefix(suffix, "/operations/") {
			return r, &Error{Code: ErrActionUncertain, Message: "Computer request outcome is unconfirmed. Verify will not repeat it. See " + s.viewer, Cause: cause}
		}
		if typed != nil {
			return r, &Error{Code: typed.Code, Message: "Could not read the computer state. See " + s.viewer, Cause: cause}
		}
		return r, err
	}
	if r.status >= 200 && r.status < 300 {
		return r, nil
	}
	if suffix == "" && method == "POST" && s.profile != nil {
		if refusal := profileRefusalError(r, s.profile, s.platform); refusal != nil {
			return r, refusal
		}
	}
	var raw map[string]json.RawMessage
	_ = json.Unmarshal(r.body, &raw)
	var detail string
	for _, key := range []string{"detail", "message", "error"} {
		if raw[key] == nil || string(raw[key]) == "null" {
			continue
		}
		_ = json.Unmarshal(raw[key], &detail)
		break
	}
	if reason := refusalReason(r); reason != "" {
		detail = string(reason)
	}
	if strings.HasPrefix(suffix, "/files/") && (r.status == 405 || (r.status == 404 && detail == "Not Found")) {
		return r, &Error{Code: ErrNotAvailableOnPlatform, Reason: ReasonFileTransferUnsupported, HTTPStatus: r.status, Message: fmt.Sprintf("This Revyl backend has no file transfer API, so it can't write more than %d bytes or read more than %d bytes of a file in a computer; nothing was transferred. Keep each WriteFile to %d bytes or less, or fetch a large file from inside the computer with Exec. See %s", maxComputerWrite, maxComputerOutput, maxComputerWrite, s.viewer)}
	}
	if suffix == "/screen/screenshot" && ((detail == "screen_unavailable" && (r.status == 409 || r.status == 503)) || (detail == "screen_starting" && r.status == 409)) {
		return r, nil
	}
	if detail == "computer_not_enabled" {
		if upgrade := macUpgradeMessage(r); upgrade != "" {
			return r, &Error{Code: ErrNotAvailableOnPlatform, Reason: ReasonUpgradeRequired, HTTPStatus: r.status, Message: upgrade + " See " + s.viewer}
		}
	}
	if detail == "computer_not_enabled" || (r.status == 503 && detail == "runtime_unavailable") {
		return r, responseFailure(r, ErrNotAvailableOnPlatform, fmt.Sprintf("Revyl refused the computer request (%s). %s See %s", detail, computerAvailability, s.viewer))
	}
	if r.status == 429 && detail == "computer_limit" {
		return r, responseFailure(r, ErrComputerLimit, "Computer admission was refused because of queued work (including iOS) or the concurrency limit. Verify will not retry the start. See "+s.viewer)
	}
	if r.status == 429 && detail == "computer_long_limit" {
		return r, responseFailure(r, ErrComputerLimit, "Revyl refused a lifetime over 2 hours: the organization already has 2 computers running longer than 2 hours (computer_long_limit). Ask for 2 hours or less, or stop one of them. See "+s.viewer)
	}
	if (suffix == "" || suffix == "/extend") && method == "POST" && r.status == 409 && detail == "lifetime_unsupported" {
		return r, lifetimeUnsupported(r, suffix == "/extend")
	}
	if suffix == "" && method == "POST" && detail == "inference_not_enabled" {
		return r, &Error{Code: ErrNotAvailableOnPlatform, Reason: ReasonInferenceNotEnabled, HTTPStatus: r.status, Message: "Local inference needs a paid Revyl plan, so this API key's organization can't use it (inference_not_enabled). Upgrade the organization's plan, or open the Mac without inference: verify.Open(ctx, verify.Target{Platform: verify.Mac})."}
	}
	if suffix == "" && method == "POST" && detail == "inference_unavailable" {
		return r, &Error{Code: ErrNotAvailableOnPlatform, Reason: ReasonInferenceUnavailable, HTTPStatus: r.status, Message: "No Mac with its own vision model is up to take this computer right now (inference_unavailable), so nothing was started. Try again later, or open the Mac without inference: verify.Open(ctx, verify.Target{Platform: verify.Mac})."}
	}
	if suffix == "/steps" {
		switch detail {
		case "step_engine_unavailable":
			s.mu.Lock()
			inference := s.inference
			s.mu.Unlock()
			message := "This computer has no vision model of its own (step_engine_unavailable), so the step didn't run. " + computerNoModel + " To click or type by description on any Mac, use Tap and Type with a verify.Element. See " + s.viewer
			if inference {
				message = "This Mac's own vision model isn't answering right now (step_engine_unavailable), so the step didn't run. computer.Inference() shows whether it is ready; try again shortly. See " + s.viewer
			}
			return r, &Error{Code: ErrNotAvailableOnPlatform, Reason: ReasonStepEngineUnavailable, HTTPStatus: r.status, Message: message}
		case "step_engine_busy":
			return r, responseFailure(r, ErrSessionBusy, "This Mac's vision model is busy with another step (step_engine_busy), so the step didn't run. Run one step at a time on a computer, and try again in a few seconds. See "+s.viewer)
		case "screen_control_held":
			return r, responseFailure(r, ErrSessionBusy, "The step didn't run: someone else is controlling this computer's screen in the viewer (screen_control_held). Try again after they release it; control frees itself after 2 minutes without input. See "+s.viewer)
		}
	}
	if r.status == 409 && detail == "extend_unsupported" {
		return r, responseFailure(r, ErrNotAvailableOnPlatform, "This computer's host can't extend its lifetime (extend_unsupported); its expiry is unchanged. See "+s.viewer)
	}
	if method == "GET" && suffix == "/recording" && r.status == 404 && detail == "recording_unavailable" {
		return r, nil
	}
	if suffix == "/screen/actions" {
		switch {
		case r.status == 422 && detail == "screen_point_outside":
			return r, nil
		case r.status == 409 && detail == "screen_starting":
			return r, nil
		case detail == "screen_target_not_found":
			return r, responseFailure(r, ErrActionFailed, "Nothing was clicked: Revyl could not find the described target on the screen (screen_target_not_found). Take a Screenshot and pass a verify.Point to Tap. See "+s.viewer)
		case detail == "screen_target_unavailable":
			return r, responseFailure(r, ErrAPI, "Nothing was clicked: Revyl could not look up the described target just now (screen_target_unavailable). It is safe to try again. See "+s.viewer)
		case detail == "screen_control_held":
			return r, responseFailure(r, ErrSessionBusy, "Nothing happened: someone else is controlling this computer's screen in the viewer (screen_control_held). Try again after they release it; control frees itself after 2 minutes without input. See "+s.viewer)
		case detail == "screen_input_uncertain" || detail == "screen_unavailable" || detail == "screen_input_unavailable":
			return r, responseFailure(r, ErrActionUncertain, fmt.Sprintf("The screen action may have happened (%s). Verify will not repeat it; take a Screenshot to check before you do. See %s", detail, s.viewer))
		case r.status == 403:
			return r, responseFailure(r, ErrAuthRejected, "Revyl refused the screen action (forbidden). The API key's owner needs the Member role or above in the organization, and CI runner keys can't control the screen yet. See "+s.viewer)
		case r.status == 503 && detail == "authentication_unavailable":
			return r, responseFailure(r, ErrAPI, "Nothing happened: Revyl could not confirm your access just now (authentication_unavailable). It is safe to try again. See "+s.viewer)
		case detail == "screen_text_unsupported":
			return r, responseFailure(r, ErrInvalidArgument, "Nothing was typed: this computer can't type some of these characters (screen_text_unsupported). See "+s.viewer)
		case detail == "screen_control_lost":
			return r, responseFailure(r, ErrSessionBusy, "Nothing happened: control of this computer's screen changed hands before the action was sent (screen_control_lost). Try again; if someone is controlling the screen in the viewer, wait until they release it, which happens on its own after 2 minutes without input. See "+s.viewer)
		case detail == "screen_key_unsupported":
			return r, responseFailure(r, ErrInvalidArgument, "Nothing was pressed: this computer can't press that key (screen_key_unsupported). Use a key PressKey lists in the docs, or TypeFocused for a printable character. See "+s.viewer)
		}
	}
	code := ErrAPI
	switch {
	case r.status == 401 || r.status == 403:
		code = ErrAuthRejected
	case detail == "run_closed":
		code = ErrSessionEnded
	case detail == "inaccessible" || detail == "invalid_handle":
		code = ErrNotFound
	case detail == "operation_not_found" || detail == "owner_unavailable":
		code = ErrActionUncertain
	case detail == "invalid_request" || r.status == 422:
		code = ErrInvalidArgument
	case detail == "start_failed":
		code = ErrSessionStartFailed
	case r.status == 409 || detail == "operation_limit":
		code = ErrSessionBusy
	case strings.HasPrefix(suffix, "/operations/") && r.status >= 500:
		code = ErrActionUncertain
	case method == "POST" && (r.status >= 500 || r.status < 400):
		code = ErrActionUncertain
	}
	reason := fmt.Sprintf("HTTP %d", r.status)
	switch detail {
	case "computer_not_enabled", "run_closed", "inaccessible", "invalid_handle", "operation_not_found", "owner_unavailable", "invalid_request", "unauthenticated", "forbidden", "runtime_unavailable", "start_failed", "computer_limit", "request_conflict", "run_conflict", "evidence_conflict", "evidence_unavailable", "authentication_unavailable", "operation_limit", "screen_starting", "screen_unavailable", "screen_control_held", "screen_control_lost", "screen_input_unavailable", "screen_input_uncertain", "screen_key_unsupported", "screen_text_unsupported", "screen_target_not_found", "screen_target_unavailable", "step_engine_unavailable", "step_engine_busy", "inference_unavailable", "inference_not_enabled":
		reason = detail
	}
	next := computerRefusalNextSteps[code]
	switch {
	case suffix == "/screen/actions" && code == ErrActionUncertain:
		next = "The screen action may have happened. Verify will not repeat it; take a Screenshot to check before you do."
	case suffix == "/screen/actions" && code == ErrInvalidArgument:
		next = "Part of the screen action may have run, so take a Screenshot to check the screen before you try again."
	case code == ErrActionUncertain && method == "GET" && !strings.HasPrefix(suffix, "/operations/"):
		next = "Nothing on the computer changed; it is safe to try again."
	}
	return r, responseFailure(r, code, fmt.Sprintf("Revyl refused the computer request (%s). %s See %s", reason, next, s.viewer))
}

// isProfileRunning reports Revyl's 409 session_profile_running refusal, carried as detail (ComputerAPIError) or a top-level code.
func isProfileRunning(r response) bool {
	if r.status != 409 {
		return false
	}
	var body map[string]any
	if json.Unmarshal(r.body, &body) != nil {
		return false
	}
	return body["code"] == "session_profile_running" || body["detail"] == "session_profile_running"
}

func (s *Session) closeComputer(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, computerObservationTimeout)
	defer cancel()
	report, err := s.stopAndSettleRelease(ctx)
	if err == nil {
		if report.Release != "confirmed" {
			err = failure(ErrActionUncertain, "Computer stop was requested, but physical release is unconfirmed. Inspect "+s.viewer)
		} else if report.State != "stopped" && report.State != "failed" && report.State != "owner_lost" {
			err = invalidComputerResponse()
		}
	}
	if err == nil {
		s.logLine("closed")
		return nil
	}
	if errors.Is(err, ErrActionUncertain) {
		var typed *Error
		errors.As(err, &typed)
		err = &Error{Code: ErrActionUncertain, Reason: typed.Reason, HTTPStatus: typed.HTTPStatus, Message: typed.Message + " A possible cause is that no computer host could be assigned. " + computerAvailability, Cause: typed.Cause}
	}
	s.logLine("close failed; inspect " + s.viewer)
	return err
}

func (s *Session) stopAndSettleRelease(ctx context.Context) (computerReport, error) {
	r, err := s.computerRequest(ctx, "POST", "/stop", nil)
	if err != nil {
		return computerReport{}, err
	}
	report, err := s.readComputerReport(r)
	settleBy := time.Now().Add(computerReleaseSettleWait)
	for err == nil && s.releaseSettling(report) && time.Now().Before(settleBy) {
		if err = pause(ctx, computerReleasePollInterval); err != nil {
			return report, err
		}
		if r, err = s.computerRequest(ctx, "GET", "/report", nil); err == nil {
			report, err = s.readComputerReport(r)
		}
	}
	if err == nil && s.releaseSettling(report) {
		err = failure(ErrReleasePending, "The computer is stopped, but its Mac hasn't confirmed the cleanup yet; Revyl keeps retrying it until the computer's lifetime ends. Call Close again to check. See "+s.viewer)
	}
	return report, err
}

func (s *Session) releaseSettling(report computerReport) bool {
	expiresAt := s.ExpiresAt()
	if report.ExpiresAt != nil && report.ExpiresAt.After(expiresAt) {
		expiresAt = *report.ExpiresAt
	}
	return report.State == "stopped" && report.Release == "unknown" && !expiresAt.IsZero() && time.Now().Before(expiresAt)
}

// callerContextKey holds the context a computer call was made with, before observationContext bounded it, so a
// session_profile_running wait can outlive the call's own deadline.
type callerContextKey struct{}

func (s *Session) observationContext(ctx context.Context) (context.Context, context.CancelFunc) {
	if _, ok := ctx.Value(callerContextKey{}).(context.Context); !ok {
		ctx = context.WithValue(ctx, callerContextKey{}, ctx)
	}
	return s.computerContext(ctx, time.Now().Add(computerObservationTimeout))
}

func lifetimeUnsupported(r response, extend bool) *Error {
	var body struct {
		Max any `json:"max_timeout_seconds"`
	}
	_ = json.Unmarshal(r.body, &body)
	fix := "a shorter Timeout"
	if max, ok := body.Max.(float64); ok && max > 0 && max == math.Trunc(max) && max <= float64(math.MaxInt64/int64(time.Second)) {
		fix = "Timeout of at most " + (time.Duration(max) * time.Second).String()
	}
	message := "No host can keep this computer running that long (lifetime_unsupported); pass " + fix + "."
	if extend {
		message = "Revyl can't extend this computer that long (lifetime_unsupported); pass " + fix + " to Extend."
	}
	return &Error{Code: ErrNotAvailableOnPlatform, Reason: ReasonLifetimeUnsupported, HTTPStatus: r.status, Message: message}
}

// computerContext bounds ctx by deadline, the computer's expiry and its lifetime.
func (s *Session) computerContext(ctx context.Context, deadline time.Time) (context.Context, context.CancelFunc) {
	if expiresAt := s.ExpiresAt(); !expiresAt.IsZero() && expiresAt.Before(deadline) {
		deadline = expiresAt
	}
	ctx, cancel := context.WithDeadline(ctx, deadline)
	if s.lifetime == nil {
		return ctx, cancel
	}
	stop := context.AfterFunc(s.lifetime, cancel)
	if s.lifetime.Err() != nil {
		cancel()
	}
	return ctx, func() { stop(); cancel() }
}

func operationTimeout(options []OperationOptions) (int64, error) {
	if len(options) > 1 {
		return 0, failure(ErrInvalidArgument, "Computer operation accepts at most one options value.")
	}
	timeout := 30 * time.Second
	if len(options) == 1 && options[0].Timeout != 0 {
		timeout = options[0].Timeout
	}
	if timeout < time.Millisecond || timeout > 5*time.Minute || timeout%time.Millisecond != 0 {
		return 0, failure(ErrInvalidArgument, "Computer operation timeout must be an integer from 1 to 300000 ms.")
	}
	return timeout.Milliseconds(), nil
}

func guestPath(path string) error {
	if path == "" || len(path) > 1024 || strings.ContainsAny(path, "\\:") {
		return failure(ErrInvalidArgument, "Computer paths must be workspace-relative, without empty, dot, parent, backslash, colon, or control-character components.")
	}
	for _, c := range []byte(path) {
		if c < 32 || c == 127 {
			return failure(ErrInvalidArgument, "Computer paths cannot contain control characters.")
		}
	}
	for _, component := range strings.Split(path, "/") {
		if component == "" || component == "." || component == ".." {
			return failure(ErrInvalidArgument, "Computer paths must be workspace-relative without empty, dot, or parent components.")
		}
	}
	return nil
}

func computerOperationID(sessionID, requestID string) string {
	namespace, _ := hex.DecodeString(strings.ReplaceAll(sessionID, "-", ""))
	h := sha1.New()
	_, _ = h.Write(namespace)
	_, _ = h.Write([]byte(requestID))
	b := h.Sum(nil)[:16]
	b[6] = b[6]&0x0f | 0x50
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}

// interruptedOperation explains an operation that stopped being observed: a Close that confirmed the stop
// ended its command, while the caller's ctx ending leaves the command possibly running.
func (s *Session) interruptedOperation(ctx context.Context, operationID string, interrupted error) error {
	if ctx.Err() != nil {
		return &Error{Code: ErrActionUncertain, Message: fmt.Sprintf("Verify stopped waiting for computer operation %s because ctx ended (%v); the command may still be running in the computer. Call Processes to find it and Terminate to stop it. See %s", operationID, ctx.Err(), s.viewer), Cause: ctx.Err()}
	}
	s.mu.Lock()
	done := s.closeDone
	s.mu.Unlock()
	if done == nil {
		return interrupted
	}
	select {
	case <-done:
	case <-ctx.Done():
		return interrupted
	}
	s.mu.Lock()
	released := s.computerReleased
	s.mu.Unlock()
	if !released {
		return interrupted
	}
	return failure(ErrSessionEnded, "The computer was closed by Close, so the command was stopped: Revyl confirmed the computer's stop and release. See "+s.viewer)
}

func (s *Session) computerOperation(ctx context.Context, command map[string]any, allowNonzero bool) (result computerResult, err error) {
	if err := s.assertComputerOpen(); err != nil {
		return result, err
	}
	requestID, err := newUUID()
	if err != nil {
		return result, failure(ErrAPI, "Could not generate a computer request ID.")
	}
	operationID := computerOperationID(s.id, requestID)
	wireCommand := maps.Clone(command)
	switch command["kind"] {
	case "exec":
		argv := command["argv"].([]string)
		encoded := make([]string, len(argv))
		for i, arg := range argv {
			encoded[i] = base64.URLEncoding.EncodeToString([]byte(arg))
		}
		wireCommand["argv_b64"] = encoded
		delete(wireCommand, "argv")
	case "file_read", "file_write", "file_stat":
		wireCommand["path_b64"] = base64.URLEncoding.EncodeToString([]byte(command["path"].(string)))
		delete(wireCommand, "path")
	}
	postCtx, cancelPost := s.observationContext(ctx)
	r, err := s.computerRequest(postCtx, "POST", "/operations", map[string]any{"computer_session_id": s.id, "request_id": requestID, "command": wireCommand})
	cancelPost()
	if err != nil {
		if errors.Is(err, ErrActionUncertain) {
			err = s.interruptedOperation(ctx, operationID, err)
		}
		return result, err
	}
	callerCtx := ctx
	ctx, cancel := s.observationContext(ctx)
	defer cancel()
	defer func() {
		if err != nil && ctx.Err() != nil {
			err = s.interruptedOperation(callerCtx, operationID, &Error{Code: ErrActionUncertain, Message: fmt.Sprintf("Computer operation %s stopped being observed; its outcome is unconfirmed. See %s", operationID, s.viewer), Cause: ctx.Err()})
		}
	}()
	for {
		if r.status != 202 {
			var envelope struct {
				ID        string `json:"computer_session_id"`
				OpID      string `json:"operation_id"`
				Evidence  string `json:"evidence"`
				Execution *struct {
					Outcome     string          `json:"outcome"`
					ErrorCode   string          `json:"error_code"`
					Termination string          `json:"termination"`
					Queued      *bool           `json:"queued"`
					Result      *computerResult `json:"result"`
				} `json:"execution"`
			}
			if decode(r, &envelope) != nil || envelope.ID != s.id || envelope.OpID != operationID || (envelope.Evidence != "recorded" && envelope.Evidence != "pending" && envelope.Evidence != "failed") || envelope.Execution == nil {
				return result, invalidComputerResponse()
			}
			execution := envelope.Execution
			kind := command["kind"].(string)
			if execution.Outcome == "succeeded" || (execution.Outcome == "failed" && execution.ErrorCode == "exec_nonzero" && allowNonzero) {
				if execution.Result == nil || execution.Result.Kind != kind {
					return result, invalidComputerResponse()
				}
				result = *execution.Result
				if result.Kind == "exec" && (result.ExitCode == nil || (execution.Outcome == "succeeded" && *result.ExitCode != 0) || (execution.Outcome == "failed" && *result.ExitCode == 0)) {
					return result, invalidComputerResponse()
				}
				if envelope.Evidence != "recorded" {
					s.logLine(fmt.Sprintf("operation %s: execution observed, report evidence %s", operationID, envelope.Evidence))
				}
				return result, nil
			}
			switch execution.Outcome {
			case "failed":
				code := ErrAPI
				switch execution.ErrorCode {
				case "exec_nonzero":
					if kind != "exec" || execution.Result == nil || execution.Result.Kind != "exec" || execution.Result.ExitCode == nil || *execution.Result.ExitCode == 0 {
						return result, invalidComputerResponse()
					}
					observed, err := decodeExec(*execution.Result)
					if err != nil {
						return result, err
					}
					return result, &Error{Code: ErrCommandFailed, Message: fmt.Sprintf("Computer exec failed (exec_nonzero, exit code %d). See %s", observed.ExitCode, s.viewer), ExecResult: &observed}
				case "not_found":
					code = ErrNotFound
				case "access_denied":
					code = ErrAccessDenied
				default:
					return result, invalidComputerResponse()
				}
				return result, failure(code, fmt.Sprintf("Computer %s failed (%s). See %s", kind, execution.ErrorCode, s.viewer))
			case "timed_out":
				if execution.Termination == "unknown" {
					return result, failure(ErrActionUncertain, fmt.Sprintf("Computer %s timed out; termination is unconfirmed. Verify will not repeat it. See %s", kind, s.viewer))
				}
				if execution.Termination != "confirmed" {
					return result, invalidComputerResponse()
				}
				if execution.Queued != nil && *execution.Queued {
					return result, failure(ErrNotStarted, fmt.Sprintf("Computer %s never started: the computer stayed busy with other operations for its whole timeout, so nothing ran. It is safe to retry, with a longer timeout or after the running command ends. See %s", kind, s.viewer))
				}
				return result, failure(ErrTimeout, fmt.Sprintf("Computer %s timed out; termination was confirmed. See %s", kind, s.viewer))
			case "unknown":
				return result, failure(ErrActionUncertain, fmt.Sprintf("Computer %s outcome is unconfirmed. Verify will not repeat it. Inspect operation %s at %s", kind, operationID, s.viewer))
			default:
				return result, invalidComputerResponse()
			}
		}
		if !bytes.Equal(bytes.TrimSpace(r.body), []byte("null")) {
			return result, invalidComputerResponse()
		}
		if err := pause(ctx, 2*time.Second); err != nil {
			return result, err
		}
		r, err = s.computerRequest(ctx, "GET", "/operations/"+operationID, nil)
		if err != nil {
			return result, err
		}
	}
}

func decodeComputerBytes(value string, max int) ([]byte, error) {
	if len(value) > ((max+2)/3)*4 || len(value)%4 != 0 {
		return nil, invalidComputerResponse()
	}
	normalized := strings.NewReplacer("-", "+", "_", "/").Replace(value)
	data, err := base64.StdEncoding.Strict().DecodeString(normalized)
	if err != nil || len(data) > max || base64.StdEncoding.EncodeToString(data) != normalized {
		return nil, invalidComputerResponse()
	}
	return data, nil
}

func decodeExec(result computerResult) (ExecResult, error) {
	if result.Kind != "exec" || result.ExitCode == nil || *result.ExitCode < -255 || *result.ExitCode > 255 {
		return ExecResult{}, invalidComputerResponse()
	}
	stdout, err := decodeComputerBytes(result.Stdout, maxComputerOutput)
	if err != nil {
		return ExecResult{}, err
	}
	stderr, err := decodeComputerBytes(result.Stderr, maxComputerOutput)
	if err != nil || len(stdout)+len(stderr) > maxComputerOutput || (result.StdoutBytes != nil && *result.StdoutBytes < 0) || (result.StderrBytes != nil && *result.StderrBytes < 0) {
		return ExecResult{}, invalidComputerResponse()
	}
	truncated := len(stdout)+len(stderr) == maxComputerOutput
	if result.Truncated != nil {
		truncated = *result.Truncated
	}
	return ExecResult{ExitCode: *result.ExitCode, Stdout: computerText(stdout), Stderr: computerText(stderr), OutputTruncated: truncated, StdoutByteCount: result.StdoutBytes, StderrByteCount: result.StderrBytes}, nil
}

func computerText(data []byte) string {
	if utf8.Valid(data) {
		return string(data)
	}
	var text strings.Builder
	for len(data) > 0 {
		r, size := utf8.DecodeRune(data)
		if r == utf8.RuneError && size == 1 {
			lead := data[0]
			expected := 1
			switch {
			case lead >= 0xc2 && lead <= 0xdf:
				expected = 2
			case lead >= 0xe0 && lead <= 0xef:
				expected = 3
			case lead >= 0xf0 && lead <= 0xf4:
				expected = 4
			}
			for size < expected && size < len(data) {
				next := data[size]
				if next < 0x80 || next > 0xbf || (size == 1 && ((lead == 0xe0 && next < 0xa0) || (lead == 0xed && next > 0x9f) || (lead == 0xf0 && next < 0x90) || (lead == 0xf4 && next > 0x8f))) {
					break
				}
				size++
			}
		}
		text.WriteRune(r)
		data = data[size:]
	}
	return text.String()
}

func (s *Session) Exec(ctx context.Context, argv []string, options ...ExecOptions) (ExecResult, error) {
	if !s.platform.computer() {
		return ExecResult{}, s.assertComputerOpen()
	}
	if len(options) > 1 {
		return ExecResult{}, failure(ErrInvalidArgument, "Exec accepts at most one options value.")
	}
	var opt ExecOptions
	if len(options) == 1 {
		opt = options[0]
	}
	if len(argv) < 1 || len(argv) > 64 || argv[0] == "" {
		return ExecResult{}, failure(ErrInvalidArgument, "exec() takes 1-64 string arguments without NUL bytes; argv and stdin together must fit in 16384 bytes.")
	}
	size := len(opt.Stdin)
	for _, arg := range argv {
		if strings.ContainsRune(arg, 0) {
			return ExecResult{}, failure(ErrInvalidArgument, "Exec arguments cannot contain NUL bytes.")
		}
		size += len(arg)
	}
	if size > 16384 {
		return ExecResult{}, failure(ErrInvalidArgument, "Exec argv and stdin together must fit in 16384 bytes.")
	}
	timeout, err := operationTimeout([]OperationOptions{{Timeout: opt.Timeout}})
	if err != nil {
		return ExecResult{}, err
	}
	result, err := s.computerOperation(ctx, map[string]any{"kind": "exec", "argv": argv, "stdin": base64.StdEncoding.EncodeToString(opt.Stdin), "timeout_ms": timeout}, opt.Check != nil && !*opt.Check)
	if err != nil {
		return ExecResult{}, err
	}
	return decodeExec(result)
}

func (s *Session) ReadFile(ctx context.Context, path string, options ...OperationOptions) ([]byte, error) {
	if !s.platform.computer() {
		return nil, s.assertComputerOpen()
	}
	if err := guestPath(path); err != nil {
		return nil, err
	}
	timeout, err := operationTimeout(options)
	if err != nil {
		return nil, err
	}
	result, err := s.computerOperation(ctx, map[string]any{"kind": "file_read", "path": path, "timeout_ms": timeout}, false)
	if err != nil {
		return nil, err
	}
	if result.Data == nil {
		return nil, invalidComputerResponse()
	}
	data, err := decodeComputerBytes(*result.Data, maxComputerOutput)
	if err != nil || len(data) < maxComputerOutput {
		return data, err
	}
	stat, err := s.Stat(ctx, path, options...)
	if err != nil {
		return nil, err
	}
	if stat.Kind != "file" || stat.Size <= maxComputerOutput {
		return data, nil
	}
	return s.downloadComputerFile(ctx, path, options)
}

func (s *Session) WriteFile(ctx context.Context, path string, data []byte, options ...OperationOptions) error {
	if !s.platform.computer() {
		return s.assertComputerOpen()
	}
	if err := guestPath(path); err != nil {
		return err
	}
	if len(data) > maxComputerWrite {
		return s.uploadComputerFile(ctx, path, data, options)
	}
	timeout, err := operationTimeout(options)
	if err != nil {
		return err
	}
	result, err := s.computerOperation(ctx, map[string]any{"kind": "file_write", "path": path, "data": base64.StdEncoding.EncodeToString(data), "timeout_ms": timeout}, false)
	if err == nil && (result.ByteCount == nil || *result.ByteCount != len(data)) {
		return invalidComputerResponse()
	}
	return err
}

func (s *Session) uploadComputerFile(ctx context.Context, path string, data []byte, options []OperationOptions) error {
	if len(data) > maxComputerTransfer {
		return failure(ErrInvalidArgument, fmt.Sprintf("WriteFile takes at most %d bytes.", maxComputerTransfer))
	}
	ctx, cancel, err := s.transferContext(ctx, options)
	if err != nil {
		return err
	}
	defer cancel()
	if err := s.assertComputerOpen(); err != nil {
		return err
	}
	r, err := s.computerRequestTimeout(ctx, "POST", "/files/uploads", map[string]any{"size_bytes": len(data)}, computerObservationTimeout)
	if err != nil {
		return err
	}
	var upload struct {
		TransferID string `json:"transfer_id"`
		SizeBytes  int    `json:"size_bytes"`
		UploadURL  string `json:"upload_url"`
	}
	if decode(r, &upload) != nil || !uuidPattern.MatchString(upload.TransferID) || upload.SizeBytes != len(data) {
		return invalidComputerResponse()
	}
	stored, err := s.client.storage(ctx, "PUT", upload.UploadURL, data, 1<<16)
	if err != nil {
		return err
	}
	if stored.status != 200 {
		return failure(ErrAPI, fmt.Sprintf("Revyl's storage refused the upload with HTTP %d, so nothing was written; it is safe to try again. See %s", stored.status, s.viewer))
	}
	r, err = s.computerRequestTimeout(ctx, "POST", "/files/uploads/"+upload.TransferID+"/commit", map[string]any{"path_b64": base64.URLEncoding.EncodeToString([]byte(path)), "append": false}, computerObservationTimeout)
	if err != nil {
		return err
	}
	transfer, err := s.awaitComputerTransfer(ctx, "upload", r, upload.TransferID)
	if err == nil && transfer.SizeBytes != nil && *transfer.SizeBytes != int64(len(data)) {
		return invalidComputerResponse()
	}
	return err
}

func (s *Session) downloadComputerFile(ctx context.Context, path string, options []OperationOptions) ([]byte, error) {
	ctx, cancel, err := s.transferContext(ctx, options)
	if err != nil {
		return nil, err
	}
	defer cancel()
	r, err := s.computerRequestTimeout(ctx, "POST", "/files/downloads", map[string]any{"path_b64": base64.URLEncoding.EncodeToString([]byte(path))}, computerObservationTimeout)
	if errors.Is(err, ErrActionUncertain) {
		if ctx.Err() != nil {
			return nil, s.readStoppedWaiting(ctx.Err())
		}
		return nil, &Error{Code: ErrAPI, Message: "Revyl's answer to starting the download never arrived; reading changes nothing in the computer, so it is safe to try again. See " + s.viewer, Cause: errors.Unwrap(err)}
	}
	if err != nil {
		return nil, err
	}
	transfer, err := s.awaitComputerTransfer(ctx, "download", r, "")
	if err != nil {
		return nil, err
	}
	defer func() {
		deleteCtx, cancelDelete := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		defer cancelDelete()
		if _, err := s.computerRequest(deleteCtx, "DELETE", "/files/downloads/"+transfer.TransferID, nil); err != nil {
			s.logLine("the download's staged copy was not deleted; Revyl's storage expires it after about a day")
		}
	}()
	if transfer.SizeBytes == nil || *transfer.SizeBytes > maxComputerTransfer || transfer.DownloadURL == nil {
		return nil, invalidComputerResponse()
	}
	stored, err := s.client.storage(ctx, "GET", *transfer.DownloadURL, nil, *transfer.SizeBytes)
	if err != nil {
		return nil, err
	}
	if stored.status != 200 {
		return nil, failure(ErrAPI, fmt.Sprintf("Revyl's storage refused the download with HTTP %d; it is safe to try again. See %s", stored.status, s.viewer))
	}
	if int64(len(stored.body)) != *transfer.SizeBytes {
		return nil, failure(ErrAPI, "The downloaded bytes did not match the file's size in the computer; it is safe to try again. See "+s.viewer)
	}
	return stored.body, nil
}

func (s *Session) awaitComputerTransfer(ctx context.Context, direction string, r response, transferID string) (computerTransfer, error) {
	transfer, err := parseComputerTransfer(r, direction, transferID)
	for err == nil && transfer.State == "pending" {
		if err = pause(ctx, computerTransferPollInterval); err == nil {
			r, err = s.computerRequest(ctx, "GET", "/files/"+direction+"s/"+transfer.TransferID, nil)
		}
		if err == nil {
			transfer, err = parseComputerTransfer(r, direction, transfer.TransferID)
		}
		if err != nil && direction == "upload" {
			return transfer, &Error{Code: ErrActionUncertain, Message: "The upload was still being written into the computer when WriteFile lost track of it, so the file may still change. Verify will not repeat it; check the file with Stat before you do. See " + s.viewer, Cause: errors.Unwrap(err)}
		}
		if err != nil && ctx.Err() != nil {
			return transfer, s.readStoppedWaiting(ctx.Err())
		}
	}
	if err != nil || transfer.State != "failed" {
		return transfer, err
	}
	code := "unknown"
	if transfer.ErrorCode != nil {
		code = *transfer.ErrorCode
	}
	mapped, ok := computerTransferErrors[code]
	if !ok && direction == "upload" {
		mapped.code, mapped.why = ErrActionUncertain, "its outcome is unknown; check the file before you try again"
	} else if !ok {
		mapped.code, mapped.why = ErrAPI, "nothing in the computer changed; it is safe to try again"
	}
	return transfer, failure(mapped.code, fmt.Sprintf("Computer file %s failed (%s): %s. See %s", direction, code, mapped.why, s.viewer))
}

func (s *Session) readStoppedWaiting(cause error) error {
	return &Error{Code: ErrTimeout, Message: "The file was still being copied out of the computer when ReadFile stopped waiting; nothing in the computer changed. Pass a larger Timeout. See " + s.viewer, Cause: cause}
}

func parseComputerTransfer(r response, direction, transferID string) (computerTransfer, error) {
	var transfer computerTransfer
	if decode(r, &transfer) != nil || transfer.Direction != direction || !uuidPattern.MatchString(transfer.TransferID) || (transferID != "" && transfer.TransferID != transferID) || (transfer.State != "pending" && transfer.State != "succeeded" && transfer.State != "failed") || (transfer.SizeBytes != nil && *transfer.SizeBytes < 0) {
		return transfer, invalidComputerResponse()
	}
	return transfer, nil
}

// transferContext bounds a transfer by the caller's Timeout when it sets one, else by computerTransferWait.
func (s *Session) transferContext(ctx context.Context, options []OperationOptions) (context.Context, context.CancelFunc, error) {
	timeout, err := operationTimeout(options)
	if err != nil {
		return nil, nil, err
	}
	wait := computerTransferWait
	if len(options) == 1 && options[0].Timeout != 0 {
		wait = time.Duration(timeout) * time.Millisecond
	}
	ctx, cancel := s.computerContext(ctx, time.Now().Add(wait))
	return ctx, cancel, nil
}

// storage sends a request to a presigned storage URL, which is its only authority: no Revyl credentials, and
// errors never carry the URL.
func (c *client) storage(ctx context.Context, method, rawURL string, body []byte, limit int64) (response, error) {
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" || u.User != nil || (u.Scheme != "https" && !(u.Scheme == "http" && (u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1" || u.Hostname() == "::1"))) {
		return response{}, invalidComputerResponse()
	}
	req, err := http.NewRequestWithContext(ctx, method, rawURL, bytes.NewReader(body))
	if err != nil {
		return response{}, invalidComputerResponse()
	}
	r, err := c.http.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return response{}, &Error{Code: ErrTimeout, Message: "Revyl's storage did not finish the " + method + " before the deadline.", Cause: ctx.Err()}
		}
		return response{}, failure(ErrAPI, "Could not reach Revyl's storage for the "+method+"; check the network and try again.")
	}
	defer r.Body.Close()
	data, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		if ctx.Err() != nil {
			return response{}, &Error{Code: ErrTimeout, Message: "Revyl's storage did not finish the " + method + " before the deadline.", Cause: ctx.Err()}
		}
		return response{}, failure(ErrAPI, "Revyl's storage answer to the "+method+" was cut off; try again.")
	}
	if int64(len(data)) > limit {
		return response{}, failure(ErrAPI, "Revyl's storage answered the "+method+" with more bytes than expected; try again.")
	}
	return response{status: r.StatusCode, body: data}, nil
}

func (s *Session) Stat(ctx context.Context, path string, options ...OperationOptions) (FileStat, error) {
	if !s.platform.computer() {
		return FileStat{}, s.assertComputerOpen()
	}
	if err := guestPath(path); err != nil {
		return FileStat{}, err
	}
	timeout, err := operationTimeout(options)
	if err != nil {
		return FileStat{}, err
	}
	result, err := s.computerOperation(ctx, map[string]any{"kind": "file_stat", "path": path, "timeout_ms": timeout}, false)
	if err != nil {
		return FileStat{}, err
	}
	if (result.FileKind != "file" && result.FileKind != "directory") || result.Size == nil || *result.Size < 0 || *result.Size > 9007199254740991 {
		return FileStat{}, invalidComputerResponse()
	}
	return FileStat{Kind: result.FileKind, Size: *result.Size}, nil
}

func (s *Session) Processes(ctx context.Context, options ...OperationOptions) ([]ComputerProcess, error) {
	if !s.platform.computer() {
		return nil, s.assertComputerOpen()
	}
	timeout, err := operationTimeout(options)
	if err != nil {
		return nil, err
	}
	result, err := s.computerOperation(ctx, map[string]any{"kind": "process_list", "timeout_ms": timeout}, false)
	if err != nil {
		return nil, err
	}
	if result.Processes == nil || len(*result.Processes) > 64 {
		return nil, invalidComputerResponse()
	}
	processes := make([]ComputerProcess, 0, len(*result.Processes))
	seen := make(map[string]bool)
	for _, process := range *result.Processes {
		if process.Handle.SessionID != s.id || !uuidPattern.MatchString(process.Handle.ID) || (process.State != "running" && process.State != "exited") || (process.ExitCode != nil && (*process.ExitCode < -255 || *process.ExitCode > 255 || process.State == "running")) || seen[process.Handle.ID] {
			return nil, invalidComputerResponse()
		}
		seen[process.Handle.ID] = true
		processes = append(processes, ComputerProcess{ID: process.Handle.ID, State: process.State, ExitCode: process.ExitCode})
	}
	return processes, nil
}

func (s *Session) Terminate(ctx context.Context, processID string, options ...OperationOptions) error {
	if !s.platform.computer() {
		return s.assertComputerOpen()
	}
	if !uuidPattern.MatchString(processID) {
		return failure(ErrInvalidArgument, "terminate() takes a process handle id from processes(), not an OS PID.")
	}
	timeout, err := operationTimeout(options)
	if err != nil {
		return err
	}
	result, err := s.computerOperation(ctx, map[string]any{"kind": "process_terminate", "handle": processHandle{SessionID: s.id, ID: processID}, "timeout_ms": timeout}, false)
	if err == nil && result.Termination != "confirmed" {
		return invalidComputerResponse()
	}
	return err
}

func (s *Session) computerScreenshot(ctx context.Context, paths ...string) ([]byte, error) {
	if err := s.assertComputerOpen(); err != nil {
		return nil, err
	}
	ctx, cancel := s.observationContext(ctx)
	defer cancel()
	observationCtx := ctx
	notReady := func() error {
		return failure(ErrSessionBusy, "The computer desktop is not ready for screenshots after its 30-second startup window. Try again later. See "+s.viewer)
	}
	var r response
	var err error
	transient := false
	for backoff := 500 * time.Millisecond; ; backoff = min(backoff*2, 2*time.Second) {
		if err = s.assertComputerOpen(); err != nil {
			return nil, err
		}
		r, err = s.computerRequest(ctx, "GET", "/screen/screenshot", nil)
		if err != nil {
			if transient && observationCtx.Err() == nil && ctx.Err() != nil && !time.Now().Before(s.computerScreenReadyUntil) {
				return nil, notReady()
			}
			return nil, err
		}
		if r.status >= 200 && r.status < 300 {
			break
		}
		remaining := time.Until(s.computerScreenReadyUntil)
		if remaining <= 0 {
			return nil, notReady()
		}
		if !transient {
			ctx, cancel = context.WithDeadline(ctx, s.computerScreenReadyUntil)
			defer cancel()
		}
		transient = true
		if err := pause(ctx, min(backoff, remaining)); err != nil {
			if observationCtx.Err() == nil && !time.Now().Before(s.computerScreenReadyUntil) {
				return nil, notReady()
			}
			return nil, err
		}
		if !time.Now().Before(s.computerScreenReadyUntil) {
			return nil, notReady()
		}
	}
	var screenshot struct {
		Width  int     `json:"width"`
		Height int     `json:"height"`
		PNG    *string `json:"png"`
	}
	if decode(r, &screenshot) != nil || screenshot.PNG == nil {
		return nil, invalidComputerResponse()
	}
	data, err := decodeComputerBytes(*screenshot.PNG, 128*maxComputerOutput)
	if err != nil || !validPNG(data) || screenshot.Width < 1 || screenshot.Width > 4095 || screenshot.Height < 1 || screenshot.Height > 4095 || int(binary.BigEndian.Uint32(data[16:20])) != screenshot.Width || int(binary.BigEndian.Uint32(data[20:24])) != screenshot.Height {
		return nil, invalidComputerResponse()
	}
	if len(paths) == 1 && paths[0] != "" {
		if err := os.MkdirAll(filepath.Dir(paths[0]), 0o755); err != nil {
			return nil, &Error{Code: ErrActionFailed, Message: "Could not create screenshot directory.", Cause: err}
		}
		if err := os.WriteFile(paths[0], data, 0o600); err != nil {
			return nil, &Error{Code: ErrActionFailed, Message: "Could not write screenshot.", Cause: err}
		}
	}
	return data, nil
}

// Extend asks Revyl to keep the computer running until at least timeout from now, up to Revyl's maximum lifetime after it started (24 hours today). It never shortens the lifetime, so retrying is safe.
func (s *Session) Extend(ctx context.Context, timeout time.Duration) error {
	if err := s.assertComputerOpen(); err != nil {
		return err
	}
	if timeout < time.Minute || timeout%time.Second != 0 {
		return failure(ErrInvalidArgument, "Extend takes whole seconds, at least 1 minute; Revyl sets the maximum.")
	}
	r, err := s.computerRequest(ctx, "POST", "/extend", map[string]int64{"timeout_seconds": int64(timeout / time.Second)})
	if err != nil {
		return err
	}
	report, err := s.readComputerReport(r)
	if err != nil {
		return err
	}
	if report.ExpiresAt == nil {
		return invalidComputerResponse()
	}
	s.mu.Lock()
	if report.ExpiresAt.After(s.expiresAt) {
		s.expiresAt = *report.ExpiresAt
	}
	s.mu.Unlock()
	s.logLine("lifetime extended to " + report.ExpiresAt.Format(time.RFC3339))
	return nil
}

// Recording returns a computer's recording after Close, waiting until Revyl has saved it, usually seconds after Close.
// It returns nil, nil when none was saved within 15 minutes or before ctx's deadline.
func (s *Session) Recording(ctx context.Context) (*ComputerRecording, error) {
	if !s.platform.computer() {
		return nil, s.assertComputerOpen()
	}
	deadline := time.Now().Add(recordingWait)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		deadline = ctxDeadline
	}
	get := func(suffix string) (response, error) {
		requestCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		return s.computerRequest(requestCtx, "GET", suffix, nil)
	}
	r, err := get("/report")
	if err != nil {
		return nil, err
	}
	report, err := s.readComputerReport(r)
	if err != nil {
		return nil, err
	}
	if report.Release != "confirmed" || (report.State != "stopped" && report.State != "failed" && report.State != "owner_lost") {
		return nil, failure(ErrSessionBusy, "The computer is still running, so it has no recording yet. Call Close first, then Recording, which waits until Revyl has saved the video. See "+s.viewer)
	}
	for waited := false; ; waited = true {
		if r, err = get("/recording"); err != nil {
			if waited && errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return nil, nil
			}
			return nil, err
		}
		if r.status != 404 {
			break
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			if waited {
				s.logLine("no recording was saved in time")
			}
			return nil, nil
		}
		if !waited {
			s.logLine("waiting for Revyl to save the recording")
		}
		timer := time.NewTimer(min(recordingPoll, remaining))
		select {
		case <-ctx.Done():
			timer.Stop()
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				s.logLine("no recording was saved in time")
				return nil, nil
			}
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
	var raw struct {
		URL       string   `json:"url"`
		Duration  *float64 `json:"duration_seconds"`
		StartedAt *string  `json:"started_at"`
	}
	if decode(r, &raw) != nil {
		return nil, invalidComputerResponse()
	}
	parsed, err := url.Parse(raw.URL)
	if err != nil || parsed.Scheme != "https" || parsed.Hostname() == "" || parsed.User != nil || parsed.Fragment != "" {
		return nil, invalidComputerResponse()
	}
	recording := &ComputerRecording{URL: raw.URL}
	if raw.Duration != nil {
		if math.IsNaN(*raw.Duration) || math.IsInf(*raw.Duration, 0) || *raw.Duration < 0 || *raw.Duration >= float64(math.MaxInt64)/float64(time.Second) {
			return nil, invalidComputerResponse()
		}
		duration := time.Duration(*raw.Duration * float64(time.Second))
		recording.Duration = &duration
	}
	if raw.StartedAt != nil {
		startedAt, err := time.Parse(time.RFC3339Nano, *raw.StartedAt)
		if err != nil {
			return nil, invalidComputerResponse()
		}
		recording.StartedAt = &startedAt
	}
	return recording, nil
}
