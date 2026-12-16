package verify

import (
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

type Platform string

func (p Platform) computer() bool { return p == Mac || p == Linux }

const (
	Web     Platform = "web"
	IOS     Platform = "ios"
	Android Platform = "android"
	Mac     Platform = "mac"
	Linux   Platform = "linux"
)

type Viewport struct {
	Width             int     `json:"width"`
	Height            int     `json:"height"`
	DeviceScaleFactor float64 `json:"device_scale_factor,omitempty"`
}

type SignIn struct {
	Path    string `json:"path"`
	Secret  string `json:"secret_name"`
	Persona string `json:"persona,omitempty"`
}

type Target struct {
	Platform Platform
	// AppID is the Revyl app to open. On web it is optional and pins one Revyl web app; BuildID needs it.
	AppID    string
	BundleID string
	// URL is the public HTTPS URL a web target opens. Without AppID, Verify finds or creates one Revyl web app for the
	// URL's origin, named "Verify web <hash>" from a SHA-256 of the host, and logs its ID once per process.
	URL string
	// AppName, on a web target without AppID, names the Revyl web app Verify finds or creates for URL, such as
	// "Checkout previews": 1 to 100 characters. Empty means "Verify web <hash>", from a SHA-256 of the URL's host.
	AppName     string
	BuildID     string
	ArtifactURL string
	// Branch is the branch: your Git branch, or a name you choose for a line of builds without Git. Web with URL: the URL
	// build lands on it, even when Git has no such branch. Web with AppID and no URL, and iOS and Android with AppID: the
	// session runs the branch's default build (its latest, or the one you pinned), and Open fails when it has none. Mac:
	// the branch the session profile's setup reads from Git. If empty, Verify detects your Git branch for build selection
	// and profiles, not URL registration. Revyl registers the URL on the one open review matching the commit, or on the
	// app's default branch if there is no unique match or detection is off.
	Branch             string
	DeviceModel        string
	OSVersion          string
	StartTimeout       time.Duration
	Timeout            time.Duration
	IdleTimeoutSeconds int
	Viewport           *Viewport
	SignIn             *SignIn
	// Inference, on a Mac computer, runs it on a Mac whose own vision model is loaded, so Validation and Extract work on
	// it and iOS and Web sessions it opens use that model too; it comes with paid Revyl plans. On an iOS or Web target
	// passed to a computer's Open, it runs that session's steps on the hosting Mac's model first, with Revyl's hosted
	// model as the fallback: nil means true inside a computer opened with Inference and false otherwise, and a pointer
	// to false opts out.
	Inference *bool
}

const macInferenceOpen = "verify.Open(ctx, verify.Target{Platform: verify.Mac, Inference: new(true)})"

var uuidPattern = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
var webPattern = regexp.MustCompile(`^https://[^/?#@\s]+(/[^?#\s]*)?$`)
var (
	schemePattern      = regexp.MustCompile(`^([A-Za-z][A-Za-z0-9+.-]*)://`)
	privateHostPattern = regexp.MustCompile(`(?i)^(localhost|.+\.localhost|.+\.local|127(\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\]|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2})$`)
	hostPortPattern    = regexp.MustCompile(`:\d*$`)
)

func validWebURL(raw string) bool {
	parsed, err := url.Parse(raw)
	return err == nil && parsed.Host != "" && webPattern.MatchString(raw) && textLength(raw) <= 2048
}

// webURLProblem says why a web target URL can't be opened, worded as the fix, or "" when it can.
func webURLProblem(raw string) string {
	if validWebURL(raw) {
		return ""
	}
	scheme, rest := "", raw
	if match := schemePattern.FindStringSubmatch(raw); match != nil {
		scheme, rest = strings.ToLower(match[1]), raw[len(match[0]):]
	}
	hostname := rest
	if end := strings.IndexAny(rest, "/?#"); end >= 0 {
		hostname = rest[:end]
	}
	if at := strings.LastIndex(hostname, "@"); at >= 0 {
		hostname = hostname[at+1:]
	}
	if privateHostPattern.MatchString(hostPortPattern.ReplaceAllString(hostname, "")) {
		return "points at this machine or a private network, and Revyl cannot reach localhost. Open a public HTTPS URL, such as a preview deployment."
	}
	if fixed := "https://" + rest; (scheme == "" || scheme == "http") && validWebURL(fixed) {
		problem := "has no scheme; add https://"
		if scheme == "http" {
			problem = "must use https://, not http://"
		}
		return problem + `, as in URL: "` + fixed + `".`
	}
	return "must be a public HTTPS URL without credentials, query, or fragment, such as https://example.com/path."
}

var signInPathPattern = regexp.MustCompile(`^/[^?#\\\s]{0,511}$`)
var personaPattern = regexp.MustCompile(`^[a-z0-9_-]{1,32}$`)

func textLength(s string) int { return len(utf16.Encode([]rune(s))) }

func isBuildBranchName(name string) bool {
	return name != "" && utf8.ValidString(name) && utf8.RuneCountInString(name) <= 255 &&
		name == strings.TrimSpace(name) && strings.IndexFunc(name, unicode.IsControl) < 0
}

// trimAppName removes the leading and trailing whitespace and U+FEFF that JavaScript's trim() removes.
func trimAppName(name string) string {
	return strings.TrimFunc(name, func(r rune) bool { return unicode.IsSpace(r) || r == '\uFEFF' })
}

func (t *Target) validate(hosted bool) error {
	bad := func(message string) error { return failure(ErrInvalidArgument, message) }
	if t.Platform != Web && t.Platform != IOS && t.Platform != Android && !t.Platform.computer() {
		return bad("Platform must be web, ios, android, mac, or linux.")
	}
	if t.StartTimeout == 0 {
		t.StartTimeout = 10 * time.Minute
	}
	if t.StartTimeout < 10*time.Second || t.StartTimeout > 30*time.Minute {
		return bad("StartTimeout must be between 10 seconds and 30 minutes.")
	}
	if t.Branch != "" && !isBuildBranchName(t.Branch) {
		return bad("Branch must have 1-255 characters without surrounding whitespace or control characters.")
	}
	if t.Platform.computer() {
		if t.Platform == Linux && t.Branch != "" {
			return bad("Branch applies only to Mac computers, whose session profile reads it; leave it out for Linux.")
		}
		if t.AppID != "" || t.BundleID != "" || t.URL != "" || t.AppName != "" || t.BuildID != "" || t.ArtifactURL != "" || t.DeviceModel != "" || t.OSVersion != "" || t.IdleTimeoutSeconds != 0 || t.Viewport != nil || t.SignIn != nil {
			return bad("Computer targets accept only Platform, StartTimeout, Timeout, Inference, and on Mac, Branch.")
		}
		if t.Platform == Linux && t.Inference != nil && *t.Inference {
			return bad("Inference is for Mac computers only; open one with " + macInferenceOpen + ".")
		}
		if t.Timeout != 0 && (t.Timeout < time.Minute || t.Timeout%time.Second != 0) {
			return bad("Timeout must be whole seconds, at least 1 minute; Revyl sets the maximum.")
		}
		return nil
	}
	if t.Timeout != 0 {
		if t.Platform == Web {
			return bad("Timeout applies only to computer targets; a web session stops after IdleTimeoutSeconds without a step or a CDP command, or at Close.")
		}
		return bad("Timeout applies only to computer targets; a mobile session stops after IdleTimeoutSeconds without a step, or at Close.")
	}
	if t.Inference != nil && !hosted {
		return bad("Inference applies only to Mac computers and to iOS and Web sessions a computer's Open starts.")
	}
	if t.Inference != nil && *t.Inference && t.Platform == Android {
		return bad("Inference runs only for iOS and Web sessions inside a Mac computer; leave it out for Android.")
	}
	if t.IdleTimeoutSeconds == 0 {
		t.IdleTimeoutSeconds = 600
	}
	if t.IdleTimeoutSeconds < 60 || t.IdleTimeoutSeconds > 3600 {
		return bad("IdleTimeoutSeconds must be between 60 and 3600.")
	}
	for _, id := range []string{t.AppID, t.BuildID} {
		if id != "" && !uuidPattern.MatchString(id) {
			return bad("AppID and BuildID must be Revyl UUIDs.")
		}
	}
	if hosted {
		if t.URL != "" || t.Branch != "" || t.ArtifactURL != "" || t.AppName != "" {
			return bad("computer.Open can't select URL, Branch, ArtifactURL or AppName. Pass AppID and BuildID UUIDs, or for iOS a BundleID such as \"com.apple.Preferences\".")
		}
		if t.BundleID != "" && t.Platform != IOS {
			return bad("BundleID works inside a computer only for iOS for now. For web and Android, pass AppID and BuildID UUIDs.")
		}
		if t.BundleID == "" && (t.AppID == "" || t.BuildID == "") || t.BundleID != "" && (t.AppID != "" || t.BuildID != "") {
			if t.Platform == IOS {
				return bad("computer.Open for iOS takes exactly one of AppID with BuildID (both Revyl UUIDs) or BundleID, such as BundleID: \"com.apple.Preferences\".")
			}
			return bad("computer.Open for web and Android needs both AppID and BuildID (Revyl UUIDs).")
		}
		if (t.DeviceModel != "" || t.OSVersion != "") && t.Platform != IOS {
			return bad("DeviceModel and OSVersion work inside a computer only for iOS; leave them out for web and Android.")
		}
	}
	if t.Platform == Web {
		if t.BundleID != "" || t.ArtifactURL != "" || t.DeviceModel != "" || t.OSVersion != "" {
			return bad("Web does not accept BundleID, ArtifactURL, DeviceModel or OSVersion; it opens a URL, such as verify.Target{Platform: verify.Web, URL: \"https://example.com\"}.")
		}
		if t.AppID == "" && t.BuildID != "" {
			return bad("BuildID needs AppID, the Revyl web app it belongs to: pass AppID with it, or URL alone to open a URL.")
		}
		if t.AppID == "" && t.URL == "" && t.Branch != "" {
			return bad("Branch needs URL or AppID: pass URL and Branch to register the URL on the branch, or AppID and Branch to open the branch's default build.")
		}
		if t.AppID == "" && t.URL == "" {
			return bad("Web needs URL, a public HTTPS URL, such as verify.Target{Platform: verify.Web, URL: \"https://example.com\"}; add AppID to pin a Revyl web app.")
		}
		if t.URL != "" {
			if problem := webURLProblem(t.URL); problem != "" {
				return bad("URL " + problem)
			}
		}
		if t.BuildID != "" && (t.URL != "" || t.Branch != "") {
			return bad("BuildID cannot be combined with URL or Branch.")
		}
		if t.AppName != "" {
			if t.AppID != "" {
				return bad("AppName names the web app Verify creates for URL; with AppID the app already exists, so pass AppID or AppName, not both.")
			}
			name := trimAppName(t.AppName)
			if name == "" || textLength(name) > 100 || strings.ContainsFunc(t.AppName, func(r rune) bool { return r < 0x20 || r >= 0x7f && r <= 0x9f }) {
				return bad("AppName must be 1 to 100 characters after trimming, with no control characters, such as verify.Target{Platform: verify.Web, URL: \"https://…\", AppName: \"Checkout previews\"}.")
			}
		}
		if v := t.Viewport; v != nil {
			if v.Width < 320 || v.Width > 3840 || v.Height < 240 || v.Height > 2160 || (v.DeviceScaleFactor != 0 && !(v.DeviceScaleFactor >= 1 && v.DeviceScaleFactor <= 3)) {
				return bad("Viewport dimensions must be 320–3840 by 240–2160, with scale 1–3 when set.")
			}
		}
		if s := t.SignIn; s != nil {
			if !signInPathPattern.MatchString(s.Path) || strings.HasPrefix(s.Path, "//") || strings.TrimSpace(s.Secret) == "" || (s.Persona != "" && !personaPattern.MatchString(s.Persona)) {
				return bad("SignIn needs a local path, a secret name, and an optional [a-z0-9_-] persona of at most 32 characters.")
			}
		}
		return nil
	}
	if t.URL != "" || t.AppName != "" || t.Viewport != nil || t.SignIn != nil {
		return bad("URL, AppName, Viewport, and SignIn apply only to web targets.")
	}
	if t.Branch != "" && (t.AppID == "" || t.BuildID != "" || t.ArtifactURL != "" || t.BundleID != "") {
		return bad("Branch picks the build of AppID: pass AppID and Branch. With BuildID, ArtifactURL or BundleID there is no build to pick.")
	}
	if !hosted {
		sources := 0
		for _, source := range []string{t.AppID, t.BuildID, t.ArtifactURL, t.BundleID} {
			if source != "" {
				sources++
			}
		}
		if sources != 1 {
			return bad("Mobile needs exactly one of AppID, BuildID, ArtifactURL, or BundleID.")
		}
		if t.ArtifactURL != "" && !strings.HasPrefix(t.ArtifactURL, "https://") {
			return bad("ArtifactURL must use HTTPS.")
		}
	}
	for _, item := range []struct {
		value string
		limit int
	}{{t.BundleID, 255}, {t.DeviceModel, 128}, {t.OSVersion, 64}} {
		if item.value != "" && (strings.TrimSpace(item.value) == "" || textLength(item.value) > item.limit) {
			return bad("Mobile identifiers must be non-empty and within their length limits.")
		}
	}
	return nil
}
