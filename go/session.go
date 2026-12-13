package verify

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

type OpenOptions struct {
	BackendURL  string
	AppURL      string
	HTTPClient  *http.Client
	StepTimeout time.Duration
	Log         func(string)
	StopOnClose *bool
	// Profile names a session profile from session.profiles in .revyl/config.yaml, such as "signed-in", that Revyl runs before
	// Open returns, or "none" for no profile. Left empty, the project's session.default_profile runs when it sets one. Open reads
	// .revyl/config.yaml from the working directory upward. Web, iOS, Android and Mac only.
	Profile string
}

// OpenOption configures Open: an OpenOptions value, or an Option from WithModel, WithCustomModel or WithAgent.
type OpenOption interface{ openOption() }

// StepOption configures Instruction: a StepOptions value, or an Option that runs the step on your own model.
type StepOption interface{ stepOption() }

// ValidationOption configures Validation: a ValidationOptions value, or an Option that runs the step on your own model.
type ValidationOption interface{ validationOption() }

type StepOptions struct{ Timeout time.Duration }
type ExtractOptions struct{ Timeout time.Duration }
type ValidationOptions struct {
	Timeout time.Duration
	Soft    bool
}

func (OpenOptions) openOption()             {}
func (StepOptions) stepOption()             {}
func (ValidationOptions) validationOption() {}

type StepResult struct {
	Type   string
	Text   string
	Passed bool
	// Value is what Extract read off the screen. Extract steps only.
	Value    string
	Reason   string
	Duration time.Duration
	// Engine is who answered, when Revyl says: "local" is the vision model on the Revyl computer the step ran on or
	// inside (a Mac opened with Inference), "hosted" is Revyl's hosted model. Empty when Revyl doesn't say.
	Engine string
	// Model is set when the step ran on your own model: its name, grounding, turns and token use.
	Model *ModelRun
}

type Session struct {
	client                   *client
	id                       string
	runID                    string
	viewer                   string
	platform                 Platform
	stepTimeout              time.Duration
	mu                       sync.Mutex
	stepRunning              bool
	closeDone                chan struct{}
	closeErr                 error
	computerReleased         bool
	releaseRetry             chan struct{}
	lifetime                 context.Context
	stopLifetime             context.CancelFunc
	log                      func(string)
	expiresAt                time.Time
	computerScreenReadyUntil time.Time
	viewerBase               string
	childOpens               sync.WaitGroup
	children                 []*Session
	leaveComputerRunning     bool
	agent                    *agent
	size                     *Size
	sizeFromHealth           bool
	screenshotScale          *screenshotScale
	host                     *Session
	profile                  *sessionProfilePlan
	appURL                   string
	startTimeout             time.Duration
	persistentName           string
	inference                bool
	inferenceReadiness       ComputerInferenceReadiness
}

func (s *Session) ID() string        { return s.id }
func (s *Session) ViewerURL() string { return s.viewer }

// ExpiresAt is when the computer stops; a hosted session reports its computer's. It is zero for sessions without one.
func (s *Session) ExpiresAt() time.Time {
	if s.host != nil {
		return s.host.ExpiresAt()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.expiresAt
}

func openOptions(options []OpenOptions) (OpenOptions, error) {
	if len(options) > 1 {
		return OpenOptions{}, failure(ErrInvalidArgument, "Open and Attach accept at most one options value.")
	}
	var opt OpenOptions
	if len(options) == 1 {
		opt = options[0]
	}
	if opt.StepTimeout == 0 {
		opt.StepTimeout = 3 * time.Minute
	}
	if opt.StepTimeout < time.Second {
		return OpenOptions{}, failure(ErrInvalidArgument, "StepTimeout must be at least one second.")
	}
	return opt, nil
}

func Open(ctx context.Context, target Target, options ...OpenOption) (*Session, error) {
	if err := target.validate(false); err != nil {
		return nil, err
	}
	settings, agent, err := splitOptions[OpenOptions](options, "Open")
	if err != nil {
		return nil, err
	}
	if agent != nil && target.Platform.computer() {
		return nil, failure(ErrNotAvailableOnPlatform, "Your own model runs steps on browsers and devices, not on computers.")
	}
	opt, err := openOptions(settings)
	if err != nil {
		return nil, err
	}
	cwd, _ := os.Getwd()
	findBranch := findSessionBranch(target.Branch, cwd)
	findRepositoryDefaultBranch := func() string { return repositoryDefaultBranch(checkoutDirectory(cwd)) }
	profile, err := planSessionProfile(opt.Profile, target.Platform, cwd, findBranch)
	if err != nil {
		return nil, err
	}
	if target.Platform == Mac && target.Branch != "" && profile == nil {
		return nil, failure(ErrInvalidArgument, "open(): Branch on a Mac computer picks the branch its session profile's setup reads from Git, and this Open runs no session profile. Pass Profile, set session.default_profile in .revyl/config.yaml, or leave out Branch.")
	}
	if ctx.Err() != nil {
		return nil, contextError(ctx)
	}
	c, viewer, err := newClient(opt)
	if err != nil {
		return nil, err
	}
	s, err := openStart(ctx, c, viewer, target, opt, agent, profile, findBranch, findRepositoryDefaultBranch)
	if err == nil || profile == nil || !profile.implicit || !isLegacyProfileRefusal(err) {
		return s, err
	}
	if opt.Log != nil {
		opt.Log("Skipping default session profile " + profile.name + ": Revyl doesn't run session profiles for API starts yet. Pass Profile: \"none\" to silence this.")
	}
	return openStart(ctx, c, viewer, target, opt, agent, nil, findBranch, findRepositoryDefaultBranch)
}

// openStart starts one session within the target's start timeout. Each call generates new session IDs. Without a BuildID,
// Revyl picks the build of AppID on findBranch's branch. A URL registers with findRepositoryDefaultBranch's answer.
func openStart(callerCtx context.Context, c *client, viewer string, target Target, opt OpenOptions, agent *agent, profile *sessionProfilePlan, findBranch func() *sessionBranch, findRepositoryDefaultBranch func() string) (*Session, error) {
	ctx, cancel := context.WithTimeout(callerCtx, target.StartTimeout)
	defer cancel()
	if target.Platform.computer() {
		return startComputer(ctx, c, viewer, target, opt, profile)
	}
	request := map[string]any{"platform": target.Platform, "idle_timeout_seconds": target.IdleTimeoutSeconds}
	var id string
	var branch *sessionBranch
	pickedByBranch := false
	if target.Platform == Web {
		appID, err := c.webAppID(ctx, target, opt.Log)
		if err != nil {
			return nil, err
		}
		build := target.BuildID
		if build == "" {
			branch = findBranch()
			if target.URL != "" {
				if build, err = c.registerWebURLBuild(ctx, appID, target.URL, branch, findRepositoryDefaultBranch(), opt.Log); err != nil {
					return nil, err
				}
			}
		}
		pickedByBranch = build == ""
		id, err = newUUID()
		if err != nil {
			return nil, failure(ErrAPI, "Could not generate a session ID.")
		}
		request["session_id"], request["app_id"] = id, appID
		if build != "" {
			request["build_id"] = build
		} else {
			branch.addTo(request)
		}
		web := map[string]any{}
		if target.Viewport != nil {
			web["viewport"] = target.Viewport
		}
		if target.SignIn != nil {
			web["sign_in"] = target.SignIn
		}
		request["web"] = web
	} else {
		request["is_simulation"] = true
		if target.AppID != "" {
			branch = findBranch()
			pickedByBranch = true
			branch.addTo(request)
		}
		for key, value := range map[string]string{"app_id": target.AppID, "build_id": target.BuildID, "app_url": target.ArtifactURL, "device_model": target.DeviceModel, "os_version": target.OSVersion} {
			if value != "" {
				request[key] = value
			}
		}
	}
	profile.addTo(request)
	var start struct {
		SessionID      string          `json:"session_id"`
		RunID          string          `json:"workflow_run_id"`
		SessionProfile json.RawMessage `json:"session_profile"`
		startBranch
	}
	r, err := withRepositoryRetry(ctx, func() (response, error) {
		r, err := c.send(ctx, http.MethodPost, "/api/v1/execution/start_device", request, false, 2*time.Minute, false)
		if err != nil || r.status >= 200 && r.status < 300 {
			return r, err
		}
		if profile != nil {
			if refusal := profileRefusalError(r, profile, target.Platform); refusal != nil {
				return r, refusal
			}
		}
		if pickedByBranch {
			if refusal := buildPickRefusal(r, target, request["app_id"].(string), branch); refusal != nil {
				return r, refusal
			}
		}
		if refusal := startRefusal(r); refusal != nil && target.Platform != Web {
			return r, refusal
		}
		return r, httpError(r)
	})
	if err != nil {
		return nil, err
	}
	if err := decode(r, &start); err != nil {
		return nil, err
	}
	if (target.Platform == Web && start.SessionID != id) || (target.Platform != Web && start.RunID == "") {
		return nil, failure(ErrSessionStartFailed, "Revyl did not acknowledge the new session.")
	}
	s := &Session{client: c, id: start.SessionID, runID: start.RunID, platform: target.Platform, stepTimeout: opt.StepTimeout, log: opt.Log, agent: agent, profile: profile}
	if target.Platform == Web {
		s.appURL = target.URL
	}
	s.viewer = viewer + "/sessions/" + url.PathEscape(s.id)
	s.logStarting()
	if pickedByBranch && branch != nil && branch.detected {
		s.noteBranchFallback(ctx, branch.name, start.startBranch)
	}
	err = s.startProfile(start.SessionProfile)
	if err == nil {
		err = s.ready(ctx, target)
	}
	if err == nil && target.Platform != Web {
		err = s.waitFirstScreen(ctx, callerCtx, false)
	}
	if errors.Is(err, ErrSessionProfileFailed) {
		return nil, err
	}
	if err != nil {
		cleanupCtx, cleanupCancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		defer cleanupCancel()
		_ = s.Close(cleanupCtx)
		return nil, err
	}
	s.logLine("ready")
	return s, nil
}

var (
	webAppsMu sync.Mutex
	webApps   = map[[4]string]string{}
)

// webAppID returns the target's AppID, or the Revyl web app for its URL's origin, found or created once per process and
// named AppName or "Verify web <hash>": the first 10 hex digits of the SHA-256 of the host, so the name in Revyl doesn't show the
// host.
func (c *client) webAppID(ctx context.Context, t Target, log func(string)) (string, error) {
	if t.AppID != "" {
		return t.AppID, nil
	}
	parsed, err := url.Parse(t.URL)
	if err != nil {
		return "", failure(ErrInvalidArgument, "URL must be public HTTPS without credentials, query, or fragment.")
	}
	host := lowerHost(parsed.Hostname())
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	} else {
		labels := strings.Split(host, ".")
		for i, label := range labels {
			labels[i] = unicodeLabel(label)
		}
		host = strings.Join(labels, ".")
	}
	if port := parsed.Port(); port != "" {
		if n, err := strconv.Atoi(port); err != nil {
			host += ":" + port
		} else if n != 443 {
			host += ":" + strconv.Itoa(n)
		}
	}
	appName := trimAppName(t.AppName)
	key := [4]string{c.base, c.token, host, appName}
	webAppsMu.Lock()
	id, ok := webApps[key]
	webAppsMu.Unlock()
	if ok {
		return id, nil
	}
	name := appName
	if name == "" {
		digest := sha256.Sum256([]byte(host))
		name = "Verify web " + hex.EncodeToString(digest[:])[:10]
	}
	r, err := c.send(ctx, http.MethodPost, "/api/v1/apps/", map[string]string{"name": name, "platform": "web"}, true, 30*time.Second, false)
	if err != nil {
		return "", err
	}
	created := r.status >= 200 && r.status < 300
	var app struct {
		ID            string `json:"id"`
		Code          string `json:"code"`
		ExistingAppID string `json:"existing_app_id"`
	}
	switch {
	case created:
		if err := decode(r, &app); err != nil {
			return "", err
		}
		if id = app.ID; id == "" {
			return "", failure(ErrAPI, "Revyl created Verify's web app for the app URL without its ID.")
		}
	case r.status == http.StatusConflict && json.Unmarshal(r.body, &app) == nil && app.Code == "app_exists" && app.ExistingAppID != "":
		id = app.ExistingAppID
	case r.status == http.StatusForbidden:
		return "", responseFailure(r, ErrAuthRejected, "Revyl refused to create Verify's web app for the app URL (HTTP 403): this API key's role can't create apps. Pass AppID with the ID of an existing Web app in Revyl, such as verify.Target{Platform: verify.Web, URL: ..., AppID: \"<id>\"}, or use a key whose role can create apps.")
	default:
		return "", httpError(r)
	}
	if !created {
		var existing struct {
			Platform string `json:"platform"`
		}
		if err := c.json(ctx, "GET", "/api/v1/apps/"+url.PathEscape(id), nil, true, 30*time.Second, &existing); err != nil {
			return "", err
		}
		if existing.Platform != "" && !strings.EqualFold(existing.Platform, "web") {
			return "", failure(ErrInvalidArgument, fmt.Sprintf("Revyl app %q (%s) is for %s, not web, so Verify can't open the URL with it. Pass AppID with the ID of a Web app in Revyl, or another AppName.", name, id, existing.Platform))
		}
	}
	webAppsMu.Lock()
	webApps[key] = id
	webAppsMu.Unlock()
	if log != nil {
		state := ""
		if created {
			state = "created; "
		}
		log(fmt.Sprintf("web: Revyl web app %s for https://%s (%spin it with AppID: %q)", id, host, state, id))
	}
	return id, nil
}

// unicodeLabel returns a host label with its xn-- punycode decoded (RFC 3492) and lowercased, or the label as written
// when it doesn't decode, so a host names the same web app however it was typed.
func unicodeLabel(label string) string {
	if !strings.HasPrefix(label, "xn--") {
		return label
	}
	const base, tMin, tMax, skew, damp = 36, 1, 26, 38, 700
	encoded := label[4:]
	var output []rune
	if delimiter := strings.LastIndexByte(encoded, '-'); delimiter >= 0 {
		for _, r := range encoded[:delimiter] {
			if r >= utf8.RuneSelf {
				return label
			}
			output = append(output, r)
		}
		encoded = encoded[delimiter+1:]
	}
	n, bias, i := 128, 72, 0
	for pos := 0; pos < len(encoded); {
		oldI, w := i, 1
		for k := base; ; k += base {
			if pos >= len(encoded) {
				return label
			}
			c := encoded[pos]
			pos++
			var digit int
			switch {
			case '0' <= c && c <= '9':
				digit = int(c-'0') + 26
			case 'a' <= c && c <= 'z':
				digit = int(c - 'a')
			case 'A' <= c && c <= 'Z':
				digit = int(c - 'A')
			default:
				return label
			}
			i += digit * w
			if i > utf8.MaxRune*(len(output)+1) {
				return label
			}
			t := min(max(k-bias, tMin), tMax)
			if digit < t {
				break
			}
			w *= base - t
		}
		count := len(output) + 1
		delta := i - oldI
		if oldI == 0 {
			delta /= damp
		} else {
			delta /= 2
		}
		delta += delta / count
		k := 0
		for delta > (base-tMin)*tMax/2 {
			delta /= base - tMin
			k += base
		}
		bias = k + (base-tMin+1)*delta/(delta+skew)
		n += i / count
		i %= count
		if n > utf8.MaxRune || (n >= 0xD800 && n <= 0xDFFF) {
			return label
		}
		output = append(output[:i], append([]rune{rune(n)}, output[i:]...)...)
		i++
	}
	return lowerHost(string(output))
}

// lowerHost lowercases a host as TypeScript and Python do: Go's ToLower maps İ to i, they map it to i and U+0307.
func lowerHost(host string) string {
	return strings.ToLower(strings.ReplaceAll(host, "\u0130", "i\u0307"))
}

// registerWebURLBuild registers the URL as a web build of the app on the named branch, else the detected Git branch, else the
// app's default branch, with the repository's default branch for an app with no connected repository to adopt.
func (c *client) registerWebURLBuild(ctx context.Context, appID, rawURL string, branch *sessionBranch, repositoryDefault string, log func(string)) (string, error) {
	body := map[string]any{"url": rawURL}
	branch.addToRegistration(body)
	if repositoryDefault != "" {
		body["repository_default_branch"] = repositoryDefault
	}
	cwd, _ := os.Getwd()
	if git := gitMetadata(checkoutDirectory(cwd)); git != nil {
		body["metadata"] = map[string]any{"git": git}
	}
	var build struct {
		ID           string `json:"id"`
		BranchName   string `json:"branch_name"`
		BranchSource string `json:"branch_source"`
		ReviewNumber int    `json:"review_number"`
	}
	if err := c.json(ctx, "POST", "/api/v1/apps/"+url.PathEscape(appID)+"/builds/external", body, true, 30*time.Second, &build); err != nil {
		return "", err
	}
	if build.ID == "" {
		return "", failure(ErrAPI, "Revyl registered the app URL without a build ID.")
	}
	if log != nil && build.BranchSource == "open_review" && build.BranchName != "" && build.ReviewNumber > 0 {
		log(fmt.Sprintf("web: Build registered on %s, the open PR/MR %d for this commit.", build.BranchName, build.ReviewNumber))
	}
	return build.ID, nil
}

// buildPickRefusal is the error for a start whose build Revyl was asked to pick and couldn't, or nil when the refusal is
// about something else.
func buildPickRefusal(r response, target Target, appID string, branch *sessionBranch) error {
	if r.status != 400 && r.status != 404 && r.status != 422 {
		return nil
	}
	var body struct {
		Detail json.RawMessage `json:"detail"`
		Code   string          `json:"code"`
	}
	if json.Unmarshal(r.body, &body) != nil {
		return nil
	}
	said, code := "", body.Code
	if json.Unmarshal(body.Detail, &said) != nil {
		var detail struct {
			Error   string `json:"error"`
			Message string `json:"message"`
		}
		if json.Unmarshal(body.Detail, &detail) != nil {
			return nil
		}
		said = detail.Message
		if detail.Error != "" {
			code = detail.Error
		}
	}
	web := target.Platform == Web
	if branch != nil && !branch.detected && (code == "branch_not_found" || code == "branch_has_no_build" || code != "repository_branch_not_found" && strings.Contains(said, `"`+branch.name+`"`)) {
		register := ""
		if web {
			register = ", or register a URL on it with verify.Target{Platform: verify.Web, URL: ..., AppID: ..., Branch: ...}"
		}
		return &Error{Code: ErrNotFound, HTTPStatus: r.status, Message: fmt.Sprintf("Branch \"%s\" has no build of Revyl app %s, so no session was started. Upload one to it with 'revyl build upload --app %s --branch \"%s\"'%s, or leave out Branch to use your checkout's Git branch, else the app's default branch.", branch.name, appID, appID, branch.name, register)}
	}
	if web && code == "web_build_not_found" {
		on := ""
		if branch != nil {
			on = " on " + branch.name + " or the app's default branch"
		}
		return &Error{Code: ErrSessionStartFailed, HTTPStatus: r.status, Message: fmt.Sprintf("Revyl app %s has no web build%s. Set URL to a deployed HTTPS URL, or build one with 'revyl build --platform web'.", appID, on)}
	}
	if web && code == "web_app_not_found" {
		return &Error{Code: ErrConfigInvalid, HTTPStatus: r.status, Message: fmt.Sprintf("Revyl has no web app %s in this API key's organization. Check AppID: it must be a Web app's ID.", appID)}
	}
	return nil
}

// startBranch is what a start response says about the branch whose build ran.
type startBranch struct {
	BranchSource  string `json:"branch_source"`
	GitBranchName string `json:"git_branch_name"`
	BranchName    string `json:"branch_name"`
	BranchOutcome string `json:"branch_outcome"`
	BuildVersion  string `json:"build_version"`
}

// noteBranchFallback logs that Revyl ran the default branch's build because the detected branch has no build yet, when the
// start response says so: branch_outcome fell_back, or from a backend before it, branch_source default_branch for the detected
// branch. A start response with neither (an older backend's web start) doesn't say why the session ran another branch's build
// (Git branch detection off, a pin, no build yet, and so on), so then it logs only which branch's build ran.
func (s *Session) noteBranchFallback(ctx context.Context, detected string, start startBranch) {
	version := func(build string) string {
		if build == "" {
			return ""
		}
		return " " + build
	}
	notice := func(used, build string) {
		if used == "" {
			used = "the default branch's"
		} else {
			used += "'s"
		}
		s.logLine(fmt.Sprintf("No build on %s yet: using %s build%s.", detected, used, version(build)))
	}
	if start.BranchOutcome != "" {
		if start.BranchOutcome == "fell_back" {
			notice(start.BranchName, start.BuildVersion)
		}
		return
	}
	source := start.BranchSource
	if source == "git_branch" || source == "explicit_branch" || source == "default_branch" && start.GitBranchName != detected {
		return
	}
	var detail struct {
		BranchName   string `json:"branch_name"`
		BuildVersion string `json:"build_version"`
	}
	if s.id != "" && s.client.json(ctx, "GET", "/api/v1/execution/device-sessions/"+url.PathEscape(s.id), nil, true, 30*time.Second, &detail) != nil {
		detail.BranchName, detail.BuildVersion = "", ""
	}
	if source != "" {
		notice(detail.BranchName, detail.BuildVersion)
	} else if detail.BranchName != "" && detail.BranchName != detected {
		s.logLine(fmt.Sprintf("Using %s's build%s, not %s's.", detail.BranchName, version(detail.BuildVersion), detected))
	}
}

func (s *Session) ready(ctx context.Context, target Target) error {
	if target.Platform == Web {
		for {
			var detail struct {
				Status         string          `json:"status"`
				RunID          string          `json:"workflow_run_id"`
				ErrorMessage   *string         `json:"error_message"`
				SessionProfile json.RawMessage `json:"session_profile"`
			}
			if err := s.client.json(ctx, "GET", "/api/v1/execution/device-sessions/"+url.PathEscape(s.id), nil, true, 30*time.Second, &detail); err != nil {
				return err
			}
			profile := reportedSessionProfile(detail.SessionProfile)
			if s.profile != nil && s.profile.name != "" && profile != nil && profile.status == "failed" {
				return profileFailedError(profile, s.profile, s.viewer)
			}
			switch detail.Status {
			case "completed", "failed", "cancelled", "timeout", "stopping":
				return failure(ErrSessionStartFailed, fmt.Sprintf("The web session ended before it was ready (%s): %s See %s", detail.Status, s.startReason(detail.ErrorMessage), s.viewer))
			case "running":
				if detail.RunID != "" {
					s.runID = detail.RunID
					r, err := s.client.send(ctx, "GET", s.workerPath("screenshot"), nil, false, 30*time.Second, true)
					if err != nil {
						return err
					}
					if r.status == 200 && validPNG(r.body) {
						if done, err := s.profileDone(profile, true); done || err != nil {
							return err
						}
					} else {
						var detail struct {
							Error string `json:"error"`
						}
						_ = json.Unmarshal(r.body, &detail)
						if r.status != 503 && r.status != 409 && detail.Error != "not_ready" {
							if r.status == 200 {
								return failure(ErrActionFailed, "Revyl readiness screenshot is not a PNG.")
							}
							return s.workerError("GET", "screenshot", r)
						}
					}
				}
			}
			if err := pause(ctx, 2*time.Second); err != nil {
				return err
			}
		}
	}
	for {
		var connection struct {
			Status  string  `json:"status"`
			URL     string  `json:"worker_ws_url"`
			Message *string `json:"message"`
		}
		if err := s.client.json(ctx, "GET", "/api/v1/execution/streaming/worker-connection/"+url.PathEscape(s.runID), nil, true, 30*time.Second, &connection); err != nil {
			return err
		}
		if connection.Status == "ready" && connection.URL != "" {
			break
		}
		if connection.Status == "cancelled" || connection.Status == "stopped" || connection.Status == "failed" {
			reason := connection.Message
			if s.id != "" {
				var detail struct {
					ErrorMessage   *string         `json:"error_message"`
					SessionProfile json.RawMessage `json:"session_profile"`
				}
				if s.client.json(ctx, "GET", "/api/v1/execution/device-sessions/"+url.PathEscape(s.id), nil, true, 30*time.Second, &detail) == nil {
					if profile := reportedSessionProfile(detail.SessionProfile); s.profile != nil && s.profile.name != "" && profile != nil && profile.status == "failed" {
						return profileFailedError(profile, s.profile, s.viewer)
					}
					if detail.ErrorMessage != nil && strings.TrimSpace(*detail.ErrorMessage) != "" {
						reason = detail.ErrorMessage
					}
				}
			}
			message := fmt.Sprintf("The %s device did not start (%s): %s", s.platform, connection.Status, s.startReason(reason))
			if s.id != "" {
				message += " See " + s.viewer
			}
			return failure(ErrSessionStartFailed, message)
		}
		if err := pause(ctx, 2*time.Second); err != nil {
			return err
		}
	}
	connectCtx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	for {
		r, err := s.client.send(connectCtx, "GET", s.workerPath("health"), nil, true, 30*time.Second, true)
		if err != nil {
			return err
		}
		if r.status == 200 {
			var health struct {
				Connected bool `json:"device_connected"`
			}
			if err := decode(r, &health); err != nil {
				return err
			}
			if health.Connected {
				break
			}
		} else if r.status != 503 {
			return s.workerError("GET", "health", r)
		}
		if err := pause(connectCtx, 2*time.Second); err != nil {
			return err
		}
	}
	if s.profile != nil && s.profile.name != "" {
		if err := s.waitForProfile(ctx); err != nil {
			return err
		}
	}
	if target.BundleID != "" {
		r, err := s.worker(ctx, "POST", "launch", map[string]string{"bundle_id": target.BundleID}, false, 30*time.Second)
		if err != nil {
			return err
		}
		var launched struct {
			Success bool   `json:"success"`
			Error   string `json:"error"`
		}
		if err := decode(r, &launched); err != nil {
			return err
		}
		if !launched.Success {
			return failure(ErrSessionStartFailed, fmt.Sprintf("Could not launch %s on the %s device: %s Check that the bundle ID names an app installed on the device. See %s", target.BundleID, s.platform, sentence(launched.Error), s.viewer))
		}
	}
	return nil
}

// startProfile logs the profile's missing-branch notice and wait, and fails at once on a profile the start response already
// reports failed.
func (s *Session) startProfile(raw json.RawMessage) error {
	plan := s.profile
	if plan == nil || plan.name == "" {
		return nil
	}
	profile := reportedSessionProfile(raw)
	if notice := missingBranchNotice(profile, plan); notice != "" {
		s.logLine(notice)
	}
	if profile != nil && profile.status == "failed" {
		return profileFailedError(profile, plan, s.viewer)
	}
	s.logLine("waiting for session profile " + plan.name)
	return nil
}

// profileDone is true once the named profile succeeded; it fails when the profile failed or the active session doesn't report it.
func (s *Session) profileDone(profile *reportedProfile, active bool) (bool, error) {
	plan := s.profile
	if plan == nil || plan.name == "" {
		return true, nil
	}
	if profile != nil && profile.status == "failed" {
		return false, profileFailedError(profile, plan, s.viewer)
	}
	if !active {
		return false, nil
	}
	if profile == nil {
		return false, profileNotReportedError(s.platform, s.viewer)
	}
	return profile.status == "succeeded", nil
}

// startReason is Revyl's reason a start failed, as a sentence that leaves out the app URL's host.
func (s *Session) startReason(reason *string) string {
	said := "no reason given"
	if reason != nil && strings.TrimSpace(*reason) != "" {
		said = *reason
	}
	if u, err := url.Parse(s.appURL); s.appURL != "" && err == nil && u.Hostname() != "" {
		for _, host := range []string{u.Hostname(), idnaHost(u.Hostname())} {
			said = regexp.MustCompile("(?i)"+regexp.QuoteMeta(host)).ReplaceAllLiteralString(said, "the app URL")
		}
	}
	return sentence(said)
}

// idnaHost is host with each non-ASCII label in its IDNA (punycode) form, as Revyl and browsers write it.
func idnaHost(host string) string {
	labels := strings.Split(lowerHost(host), ".")
	for i, label := range labels {
		if encoded, ok := punycode(label); ok {
			labels[i] = "xn--" + encoded
		}
	}
	return strings.Join(labels, ".")
}

const (
	punycodeBase = 36
	punycodeTMin = 1
	punycodeTMax = 26
	punycodeSkew = 38
	punycodeDamp = 700
)

// punycode encodes a label as RFC 3492 says, and reports false for an all-ASCII label.
func punycode(label string) (string, bool) {
	runes := []rune(label)
	var out []byte
	for _, r := range runes {
		if r < 0x80 {
			out = append(out, byte(r))
		}
	}
	basic := len(out)
	if basic == len(runes) {
		return "", false
	}
	if basic > 0 {
		out = append(out, '-')
	}
	n, delta, bias, handled := 0x80, 0, 72, basic
	for handled < len(runes) {
		next := int(^uint32(0) >> 1)
		for _, r := range runes {
			if int(r) >= n && int(r) < next {
				next = int(r)
			}
		}
		delta += (next - n) * (handled + 1)
		n = next
		for _, r := range runes {
			if int(r) < n {
				delta++
			}
			if int(r) != n {
				continue
			}
			q := delta
			for k := punycodeBase; ; k += punycodeBase {
				t := min(max(k-bias, punycodeTMin), punycodeTMax)
				if q < t {
					break
				}
				out = append(out, punycodeDigit(t+(q-t)%(punycodeBase-t)))
				q = (q - t) / (punycodeBase - t)
			}
			out = append(out, punycodeDigit(q))
			bias = punycodeAdapt(delta, handled+1, handled == basic)
			delta = 0
			handled++
		}
		delta++
		n++
	}
	return string(out), true
}

func punycodeDigit(d int) byte {
	if d < 26 {
		return byte('a' + d)
	}
	return byte('0' + d - 26)
}

func punycodeAdapt(delta, points int, first bool) int {
	if first {
		delta /= punycodeDamp
	} else {
		delta /= 2
	}
	delta += delta / points
	k := 0
	for delta > (punycodeBase-punycodeTMin)*punycodeTMax/2 {
		delta /= punycodeBase - punycodeTMin
		k += punycodeBase
	}
	return k + (punycodeBase-punycodeTMin+1)*delta/(delta+punycodeSkew)
}

func (s *Session) waitForProfile(ctx context.Context) error {
	if s.id == "" {
		return profileNotReportedError(s.platform, s.viewer)
	}
	for {
		var detail struct {
			Status         string          `json:"status"`
			ErrorMessage   *string         `json:"error_message"`
			SessionProfile json.RawMessage `json:"session_profile"`
		}
		if err := s.client.json(ctx, "GET", "/api/v1/execution/device-sessions/"+url.PathEscape(s.id), nil, true, 30*time.Second, &detail); err != nil {
			return err
		}
		profile := reportedSessionProfile(detail.SessionProfile)
		if (profile == nil || profile.status != "failed") && endedStatuses[detail.Status] {
			return failure(ErrSessionStartFailed, fmt.Sprintf("The %s session ended before session profile %s finished (%s): %s See %s", s.platform, s.profile.name, detail.Status, s.startReason(detail.ErrorMessage), s.viewer))
		}
		if done, err := s.profileDone(profile, detail.Status == "running"); done || err != nil {
			return err
		}
		if err := pause(ctx, 2*time.Second); err != nil {
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return &Error{Code: ErrTimeout, Message: fmt.Sprintf("Session profile %s did not finish before the %s session's start timeout. See %s", s.profile.name, s.platform, s.viewer), Cause: ctx.Err()}
			}
			return err
		}
	}
}

var endedStatuses = map[string]bool{"completed": true, "failed": true, "cancelled": true, "timeout": true, "stopping": true}

func (s *Session) logStarting() {
	if s.id == "" {
		s.logLine("starting " + string(s.platform) + " session (run " + s.runID + ")")
		return
	}
	s.logLine("starting " + string(s.platform) + " session " + s.viewer)
}

func (s *Session) workerPath(action string) string {
	return "/api/v1/execution/device-proxy/" + url.PathEscape(s.runID) + "/" + action
}

var sessionNotRunning = regexp.MustCompile(`(?i)session is (not running|not active|stopping)`)

var webTargetErrors = map[string]bool{"stale_target": true, "target_unstable": true, "invalid_coordinates": true, "target_not_found": true, "unsupported_web_element": true, "invalid_action": true, "grounding_failed": true, "password_field_required": true, "password_focus_changed": true}

func (s *Session) workerError(method, action string, r response) error {
	var detail struct {
		Error     string          `json:"error"`
		Code      string          `json:"code"`
		Detail    json.RawMessage `json:"detail"`
		Message   string          `json:"message"`
		Uncertain bool            `json:"execution_uncertain"`
	}
	_ = json.Unmarshal(r.body, &detail)
	reason := detail.Message
	var text string
	if json.Unmarshal(detail.Detail, &text) == nil {
		reason = text
	}
	targetError := detail.Error
	if targetError == "" {
		targetError = reason
	}
	focusCode := detail.Error
	if focusCode == "" {
		focusCode = detail.Code
	}
	code := ErrActionFailed
	switch {
	case r.status == 401 || r.status == 403:
		return httpError(r)
	case r.status == 501 || detail.Error == "not_available_on_platform" || detail.Error == "step_output_not_available":
		code = ErrNotAvailableOnPlatform
	case focusCode == "no_focused_input":
		return &Error{Code: ErrActionFailed, Reason: ReasonNoFocusedInput, HTTPStatus: r.status, Message: "Nothing was typed: no text field has focus (no_focused_input). Use session.Type(ctx, verify.Element(\"the email field\"), text), which taps the field and types into it, or tap the field first. See " + s.viewer}
	case focusCode == "focused_input_unavailable":
		return &Error{Code: ErrNotAvailableOnPlatform, Reason: ReasonFocusedInputUnavailable, HTTPStatus: r.status, Message: "Nothing was typed: this device can't tell which field has focus (focused_input_unavailable), so TypeFocused can't type on it. Use session.Type(ctx, verify.Element(\"the email field\"), text), which taps the field and types into it. See " + s.viewer}
	case webTargetErrors[targetError]:
		return responseFailure(r, ErrActionFailed, fmt.Sprintf("%s could not act on the screen (%s). Take a fresh screenshot and try again. See %s", strings.Split(action, "/")[0], targetError, s.viewer))
	case r.status == 404 || r.status == 410:
		code = ErrSessionEnded
	case r.status == 409:
		code = ErrSessionBusy
		if sessionNotRunning.MatchString(reason) || sessionNotRunning.MatchString(detail.Error) {
			code = ErrSessionEnded
		}
	case method == "POST" && (detail.Uncertain || detail.Error == "request_timeout" || detail.Error == "connection_closed" || detail.Error == "protocol_error"):
		code = ErrActionUncertain
	}
	return responseFailure(r, code, fmt.Sprintf("Revyl session request failed (HTTP %d). See %s", r.status, s.viewer))
}

func (s *Session) sessionEndError() error {
	s.mu.Lock()
	closed := s.closeDone != nil
	s.mu.Unlock()
	if closed {
		return failure(ErrSessionEnded, "The session was closed.")
	}
	if s.lifetime != nil && s.lifetime.Err() != nil {
		return failure(ErrSessionEnded, "The parent session was closed.")
	}
	if expiresAt := s.ExpiresAt(); !expiresAt.IsZero() && !time.Now().Before(expiresAt) {
		return failure(ErrSessionEnded, "The session lifetime has expired.")
	}
	return nil
}

func (s *Session) worker(ctx context.Context, method, action string, body any, retry bool, timeout time.Duration) (response, error) {
	if err := s.sessionEndError(); err != nil {
		return response{}, err
	}
	requestCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	if expiresAt := s.ExpiresAt(); !expiresAt.IsZero() {
		var expireCancel context.CancelFunc
		requestCtx, expireCancel = context.WithDeadline(requestCtx, expiresAt)
		defer expireCancel()
	}
	if s.lifetime != nil {
		stop := context.AfterFunc(s.lifetime, cancel)
		defer stop()
		if s.lifetime.Err() != nil {
			cancel()
		}
	}
	r, err := s.client.send(requestCtx, method, s.workerPath(action), body, retry, timeout, true)
	if err != nil {
		if ended := s.sessionEndError(); ended != nil {
			return response{}, ended
		}
	}
	if err == nil && (r.status < 200 || r.status >= 300) {
		err = s.workerError(method, action, r)
	}
	return r, err
}

func (s *Session) Close(ctx context.Context) error {
	s.mu.Lock()
	if done := s.closeDone; done != nil {
		s.mu.Unlock()
		select {
		case <-done:
			return s.confirmPendingRelease(ctx)
		default:
		}
		select {
		case <-done:
			return s.confirmPendingRelease(ctx)
		case <-ctx.Done():
			return contextError(ctx)
		}
	}
	s.closeDone = make(chan struct{})
	s.mu.Unlock()
	if s.platform.computer() {
		s.stopLifetime()
		childErr := s.closeChildren(ctx)
		err := childErr
		released := false
		if !s.leaveComputerRunning {
			err = s.closeComputer(ctx)
			released = err == nil
			if err == nil && s.persistentName != "" {
				err = s.awaitPersistentSave(ctx)
			}
			if err != nil {
				err = errors.Join(err, childErr)
			} else if childErr != nil {
				s.logLine("child stop failed; parent physical release is confirmed")
			}
		} else {
			s.logLine("detached; computer left running")
		}
		s.mu.Lock()
		s.closeErr, s.computerReleased = err, released
		close(s.closeDone)
		s.mu.Unlock()
		return err
	}
	closeCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	path := "/api/v1/execution/device/sessions/" + url.PathEscape(s.id) + "/stop"
	if s.id == "" {
		path = "/api/v1/execution/device/status/cancel/" + url.PathEscape(s.runID)
	}
	var result map[string]any
	err := s.client.json(closeCtx, "POST", path, nil, true, 30*time.Second, &result)
	s.mu.Lock()
	s.closeErr = err
	close(s.closeDone)
	s.mu.Unlock()
	return err
}

func (s *Session) confirmPendingRelease(ctx context.Context) error {
	s.mu.Lock()
	err := s.closeErr
	if s.releaseRetry == nil {
		s.releaseRetry = make(chan struct{}, 1)
	}
	retry := s.releaseRetry
	s.mu.Unlock()
	if !errors.Is(err, ErrReleasePending) {
		return err
	}
	if ctx.Err() != nil {
		return contextError(ctx)
	}
	select {
	case retry <- struct{}{}:
	case <-ctx.Done():
		return contextError(ctx)
	}
	defer func() { <-retry }()
	s.mu.Lock()
	err = s.closeErr
	s.mu.Unlock()
	if !errors.Is(err, ErrReleasePending) {
		return err
	}
	err = s.closeComputer(ctx)
	if err == nil && s.persistentName != "" {
		err = s.awaitPersistentSave(ctx)
	}
	if err != nil && ctx.Err() != nil {
		return err
	}
	s.mu.Lock()
	s.closeErr = err
	s.mu.Unlock()
	return err
}

func (s *Session) closeChildren(ctx context.Context) error {
	budget := 5 * time.Second
	if deadline, ok := ctx.Deadline(); ok {
		budget = min(budget, max(time.Until(deadline)/2, 0))
	}
	ctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	done := make(chan struct{})
	go func() {
		s.childOpens.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
		return contextError(ctx)
	}
	s.mu.Lock()
	children := append([]*Session(nil), s.children...)
	s.mu.Unlock()
	var err error
	for _, child := range children {
		err = errors.Join(err, child.Close(ctx))
	}
	return err
}

func validPNG(data []byte) bool {
	return len(data) >= 24 && bytes.Equal(data[:8], []byte{137, 80, 78, 71, 13, 10, 26, 10}) && binary.BigEndian.Uint32(data[16:20]) > 0 && binary.BigEndian.Uint32(data[20:24]) > 0
}

func (s *Session) Screenshot(ctx context.Context, paths ...string) ([]byte, error) {
	if len(paths) > 1 {
		return nil, failure(ErrInvalidArgument, "Screenshot accepts at most one path.")
	}
	if s.platform.computer() {
		return s.computerScreenshot(ctx, paths...)
	}
	ctx, cancel := context.WithTimeout(ctx, 95*time.Second)
	defer cancel()
	r, err := s.worker(ctx, "GET", "screenshot", nil, true, 30*time.Second)
	if err != nil {
		return nil, err
	}
	if !validPNG(r.body) {
		return nil, failure(ErrActionFailed, "Revyl returned a screenshot that is not a PNG.")
	}
	if len(paths) == 1 && paths[0] != "" {
		if err := os.MkdirAll(filepath.Dir(paths[0]), 0o755); err != nil {
			return nil, &Error{Code: ErrActionFailed, Message: "Could not create screenshot directory.", Cause: err}
		}
		if err := os.WriteFile(paths[0], r.body, 0o600); err != nil {
			return nil, &Error{Code: ErrActionFailed, Message: "Could not write screenshot.", Cause: err}
		}
	}
	return r.body, nil
}

func newUUID() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:]), nil
}
