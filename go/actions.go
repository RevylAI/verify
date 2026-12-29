package verify

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

// Location is where an exact action acts: a Point in screenshot pixels, or an Element that Revyl's grounding
// model finds on the current screen.
type Location interface{ location() }

// Point is a position in screenshot pixels, from the top-left corner.
type Point struct{ X, Y int }

// Element describes an element by its visible text or look, such as "Login button".
type Element string

func (Point) location()   {}
func (Element) location() {}

// Size is a screen size in pixels.
type Size struct{ Width, Height int }

// SwipeDirection is the way the finger moves: SwipeUp scrolls content down.
type SwipeDirection string

const (
	SwipeUp    SwipeDirection = "up"
	SwipeDown  SwipeDirection = "down"
	SwipeLeft  SwipeDirection = "left"
	SwipeRight SwipeDirection = "right"
)

// Key is a key PressKey can press on the focused element. iOS and Android take KeyEnter and KeyBackspace; Web
// takes every Key constant, and with modifiers also a lowercase letter or digit, such as Key("a").
type Key string

const (
	KeyEnter      Key = "enter"
	KeyBackspace  Key = "backspace"
	KeyTab        Key = "tab"
	KeyEscape     Key = "escape"
	KeyDelete     Key = "delete"
	KeySpace      Key = "space"
	KeyArrowUp    Key = "arrowup"
	KeyArrowDown  Key = "arrowdown"
	KeyArrowLeft  Key = "arrowleft"
	KeyArrowRight Key = "arrowright"
	KeyHome       Key = "home"
	KeyEnd        Key = "end"
	KeyPageUp     Key = "pageup"
	KeyPageDown   Key = "pagedown"
)

var webKeys = []struct {
	key  Key
	wire string
}{
	{KeyEnter, "Enter"}, {KeyBackspace, "Backspace"}, {KeyTab, "Tab"}, {KeyEscape, "Escape"}, {KeyDelete, "Delete"},
	{KeySpace, "Space"}, {KeyArrowUp, "ArrowUp"}, {KeyArrowDown, "ArrowDown"}, {KeyArrowLeft, "ArrowLeft"},
	{KeyArrowRight, "ArrowRight"}, {KeyHome, "Home"}, {KeyEnd, "End"}, {KeyPageUp, "PageUp"}, {KeyPageDown, "PageDown"},
}

func webKey(key Key) (string, bool) {
	for _, entry := range webKeys {
		if entry.key == key {
			return entry.wire, true
		}
	}
	return "", false
}

// KeyModifier is a key held while PressKey presses a key on Web.
type KeyModifier string

const (
	ModifierCtrl  KeyModifier = "ctrl"
	ModifierShift KeyModifier = "shift"
	ModifierAlt   KeyModifier = "alt"
	ModifierMeta  KeyModifier = "meta"
)

// KeyOptions configures PressKey.
type KeyOptions struct {
	// Modifiers are held while the key is pressed: up to four of ModifierCtrl, ModifierShift, ModifierAlt and
	// ModifierMeta. Web and Mac computers, where ModifierMeta is Command.
	Modifiers []KeyModifier
	// Settle waits for the screen to settle before the call returns. Defaults to true; see TapOptions.Settle.
	Settle *bool
}

// LongPressOptions configures LongPress.
type LongPressOptions struct {
	// Duration is how long to hold, in whole milliseconds from 1 millisecond to 5 seconds. Zero leaves it to
	// Revyl, which holds for 1.5 seconds.
	Duration time.Duration
	// Settle waits for the screen to settle before the call returns. Defaults to true; see TapOptions.Settle.
	Settle *bool
}

// TapOptions configures Tap, DoubleTap, Select and UploadFile.
type TapOptions struct {
	// Settle waits for the screen to settle before the call returns. Defaults to true. On Web the runtime otherwise
	// waits up to about 6 seconds after each action for the page to stop changing; new(false) returns as soon as the
	// input is sent, so the screen may not show the result yet. iOS, Android and computers don't wait, so false
	// changes nothing there.
	Settle *bool
}

// DragOptions configures Drag.
type DragOptions struct {
	// Settle waits for the screen to settle before the call returns. Defaults to true; see TapOptions.Settle.
	Settle *bool
}

func skipSettle(settle *bool) bool { return settle != nil && !*settle }

const invalidModifiers = "PressKey modifiers are up to four of ModifierCtrl, ModifierShift, ModifierAlt and ModifierMeta."

var keyLetterPattern = regexp.MustCompile(`^[a-z0-9]$`)

func checkKey(platform Platform, key Key, modifiers []KeyModifier) error {
	if len(modifiers) > 4 {
		return failure(ErrInvalidArgument, invalidModifiers)
	}
	for _, modifier := range modifiers {
		if modifier != ModifierCtrl && modifier != ModifierShift && modifier != ModifierAlt && modifier != ModifierMeta {
			return failure(ErrInvalidArgument, invalidModifiers)
		}
	}
	_, named := webKey(key)
	if platform != Web {
		if (key == KeyEnter || key == KeyBackspace) && len(modifiers) == 0 {
			return nil
		}
		if len(modifiers) > 0 || named {
			return failure(ErrNotAvailableOnPlatform, "On iOS and Android, PressKey takes only KeyEnter or KeyBackspace, with no modifiers; tap the on-screen control instead.")
		}
		return failure(ErrInvalidArgument, "PressKey takes KeyEnter or KeyBackspace.")
	}
	if named || (keyLetterPattern.MatchString(string(key)) && len(modifiers) > 0) {
		return nil
	}
	return failure(ErrInvalidArgument, "PressKey takes KeyEnter, KeyBackspace, KeyTab, KeyEscape, KeyDelete, KeySpace, KeyArrowUp, KeyArrowDown, KeyArrowLeft, KeyArrowRight, KeyHome, KeyEnd, KeyPageUp or KeyPageDown, or a lowercase letter or digit with modifiers, such as PressKey(ctx, Key(\"a\"), KeyOptions{Modifiers: []KeyModifier{ModifierCtrl}}).")
}

// TypeOptions configures Type and TypeFocused.
type TypeOptions struct {
	// Clear empties the field before typing. Defaults to true.
	Clear *bool
	// Settle waits for the screen to settle before the call returns. Defaults to true; see TapOptions.Settle.
	Settle *bool
}

// SwipeOptions configures Swipe.
type SwipeOptions struct {
	// From is where the swipe starts. Defaults to the screen's center.
	From Location
	// Settle waits for the screen to settle before the call returns. Defaults to true; see TapOptions.Settle.
	Settle *bool
}

func validDirection(direction SwipeDirection) bool {
	return direction == SwipeUp || direction == SwipeDown || direction == SwipeLeft || direction == SwipeRight
}

func checkLocation(at Location) (Location, error) {
	switch at := at.(type) {
	case Element:
		target := strings.TrimSpace(string(at))
		if target == "" || textLength(string(at)) > 500 {
			return nil, failure(ErrInvalidArgument, "An Element is a description of 1 to 500 characters.")
		}
		return Element(target), nil
	case Point:
		if at.X >= 0 && at.Y >= 0 {
			return at, nil
		}
	}
	return nil, failure(ErrInvalidArgument, "A location is a Point in non-negative whole screenshot pixels, or an Element description.")
}

// Tap taps a point in screenshot pixels, or an element Revyl locates from a description, and returns the point
// tapped in screenshot pixels.
func (s *Session) Tap(ctx context.Context, at Location, options ...TapOptions) (Point, error) {
	if len(options) > 1 {
		return Point{}, failure(ErrInvalidArgument, "Tap accepts at most one options value.")
	}
	if s.platform.computer() {
		return s.computerTap(ctx, at)
	}
	at, err := checkLocation(at)
	if err != nil {
		return Point{}, err
	}
	if at, err = s.toDevice(ctx, at); err != nil {
		return Point{}, err
	}
	if s.platform == IOS {
		if _, err := s.readScreenshotSize(ctx, false); err != nil {
			return Point{}, err
		}
	}
	point, err := s.perform(ctx, deviceAction{kind: "tap", at: at, skipSettle: len(options) == 1 && skipSettle(options[0].Settle)}, "")
	if err != nil {
		return Point{}, err
	}
	return s.toScreenshot(ctx, *point)
}

// Type taps a text field and types into it, clearing it first unless TypeOptions.Clear is false. It returns the point tapped.
func (s *Session) Type(ctx context.Context, at Location, text string, options ...TypeOptions) (Point, error) {
	if len(options) > 1 {
		return Point{}, failure(ErrInvalidArgument, "Type accepts at most one options value.")
	}
	if s.platform.computer() {
		return s.computerType(ctx, at, text, len(options) == 0 || options[0].Clear == nil || *options[0].Clear)
	}
	if textLength(text) > 16384 {
		return Point{}, failure(ErrInvalidArgument, "Type takes text of at most 16384 characters.")
	}
	at, err := checkLocation(at)
	if err != nil {
		return Point{}, err
	}
	if at, err = s.toDevice(ctx, at); err != nil {
		return Point{}, err
	}
	if s.platform == IOS {
		if _, err := s.readScreenshotSize(ctx, false); err != nil {
			return Point{}, err
		}
	}
	clearFirst := len(options) == 0 || options[0].Clear == nil || *options[0].Clear
	point, err := s.perform(ctx, deviceAction{kind: "type", at: at, text: text, clear: clearFirst, skipSettle: len(options) == 1 && skipSettle(options[0].Settle)}, "")
	if err != nil {
		return Point{}, err
	}
	return s.toScreenshot(ctx, *point)
}

// Swipe swipes from a location or the screen's center. SwipeUp moves the finger up, which scrolls content down.
func (s *Session) Swipe(ctx context.Context, direction SwipeDirection, options ...SwipeOptions) error {
	if s.platform.computer() {
		return s.computerAgentUnavailable("Swipe")
	}
	if len(options) > 1 {
		return failure(ErrInvalidArgument, "Swipe accepts at most one options value.")
	}
	if !validDirection(direction) {
		return failure(ErrInvalidArgument, "Swipe takes SwipeUp, SwipeDown, SwipeLeft or SwipeRight.")
	}
	action := deviceAction{kind: "swipe", direction: direction, skipSettle: len(options) == 1 && skipSettle(options[0].Settle)}
	if len(options) == 1 && options[0].From != nil {
		from, err := checkLocation(options[0].From)
		if err != nil {
			return err
		}
		if from, err = s.toDevice(ctx, from); err != nil {
			return err
		}
		action.at = from
	}
	_, err := s.perform(ctx, action, "")
	return err
}

// TypeFocused types into the field that already has focus, without tapping, clearing it first unless
// TypeOptions.Clear is false; on a Mac computer Clear must point to false. When nothing has focus it returns
// ErrActionFailed with ReasonNoFocusedInput and types nothing.
func (s *Session) TypeFocused(ctx context.Context, text string, options ...TypeOptions) error {
	if s.platform.computer() {
		return s.computerTypeFocused(ctx, text, options)
	}
	if len(options) > 1 {
		return failure(ErrInvalidArgument, "TypeFocused accepts at most one options value.")
	}
	if textLength(text) > 16384 {
		return failure(ErrInvalidArgument, "TypeFocused takes text of at most 16384 characters.")
	}
	clearFirst := len(options) == 0 || options[0].Clear == nil || *options[0].Clear
	_, err := s.perform(ctx, deviceAction{kind: "type_focused", text: text, clear: clearFirst, skipSettle: len(options) == 1 && skipSettle(options[0].Settle)}, "")
	var failed *Error
	if s.platform != Web && errors.As(err, &failed) && failed.HTTPStatus == 422 {
		return &Error{Code: ErrNotAvailableOnPlatform, HTTPStatus: 422, Message: "TypeFocused isn't available on iOS and Android sessions. Use session.Type(ctx, verify.Element(\"the email field\"), text), which taps the field and types into it.", Cause: err}
	}
	return err
}

// DoubleTap double-taps a point in screenshot pixels, or an element Revyl locates from a description, and returns
// the point in screenshot pixels.
func (s *Session) DoubleTap(ctx context.Context, at Location, options ...TapOptions) (Point, error) {
	if s.platform.computer() {
		return Point{}, s.computerAgentUnavailable("DoubleTap")
	}
	if len(options) > 1 {
		return Point{}, failure(ErrInvalidArgument, "DoubleTap accepts at most one options value.")
	}
	return s.pointAction(ctx, deviceAction{kind: "double_tap", at: at, skipSettle: len(options) == 1 && skipSettle(options[0].Settle)})
}

// LongPress presses and holds a point in screenshot pixels, or an element Revyl locates from a description, and
// returns the point in screenshot pixels.
func (s *Session) LongPress(ctx context.Context, at Location, options ...LongPressOptions) (Point, error) {
	if s.platform.computer() {
		return Point{}, s.computerAgentUnavailable("LongPress")
	}
	if len(options) > 1 {
		return Point{}, failure(ErrInvalidArgument, "LongPress accepts at most one options value.")
	}
	action := deviceAction{kind: "long_press", at: at, skipSettle: len(options) == 1 && skipSettle(options[0].Settle)}
	if len(options) == 1 && options[0].Duration != 0 {
		duration := options[0].Duration
		if duration < time.Millisecond || duration > 5*time.Second || duration%time.Millisecond != 0 {
			return Point{}, failure(ErrInvalidArgument, "LongPress Duration must be whole milliseconds from 1 millisecond to 5 seconds.")
		}
		action.durationMs = int(duration.Milliseconds())
	}
	return s.pointAction(ctx, action)
}

func (s *Session) pointAction(ctx context.Context, action deviceAction) (Point, error) {
	at, err := checkLocation(action.at)
	if err != nil {
		return Point{}, err
	}
	if action.at, err = s.toDevice(ctx, at); err != nil {
		return Point{}, err
	}
	if s.platform == IOS {
		if _, err := s.readScreenshotSize(ctx, false); err != nil {
			return Point{}, err
		}
	}
	point, err := s.perform(ctx, action, "")
	if err != nil {
		return Point{}, err
	}
	return s.toScreenshot(ctx, *point)
}

// Select chooses an option in a native dropdown (a <select> element) by the option's exact visible label, and returns
// the point it used in screenshot pixels. Web only.
func (s *Session) Select(ctx context.Context, at Location, option string, options ...TapOptions) (Point, error) {
	if s.platform.computer() {
		return Point{}, s.computerAgentUnavailable("Select")
	}
	if s.platform != Web {
		return Point{}, failure(ErrNotAvailableOnPlatform, "Select is available only on web sessions; on iOS and Android, tap the control and then the option.")
	}
	if len(options) > 1 {
		return Point{}, failure(ErrInvalidArgument, "Select accepts at most one options value.")
	}
	if length := utf8.RuneCountInString(option); length == 0 || length > 256 || !utf8.ValidString(option) {
		return Point{}, failure(ErrInvalidArgument, "Select takes the option's visible label, 1 to 256 characters.")
	}
	return s.pointAction(ctx, deviceAction{kind: "select", at: at, text: option, skipSettle: len(options) == 1 && skipSettle(options[0].Settle)})
}

// UploadFile clicks the control that opens a page's file chooser and picks one local file of at most 10 MiB. It returns
// the point it clicked in screenshot pixels. Web only.
func (s *Session) UploadFile(ctx context.Context, at Location, path string, options ...TapOptions) (Point, error) {
	if s.platform.computer() {
		return Point{}, s.computerAgentUnavailable("UploadFile")
	}
	if s.platform != Web {
		return Point{}, failure(ErrNotAvailableOnPlatform, "UploadFile is available only on web sessions.")
	}
	if len(options) > 1 {
		return Point{}, failure(ErrInvalidArgument, "UploadFile accepts at most one options value.")
	}
	file, err := readUploadFile(path)
	if err != nil {
		return Point{}, err
	}
	return s.pointAction(ctx, deviceAction{kind: "upload_file", at: at, file: file, skipSettle: len(options) == 1 && skipSettle(options[0].Settle)})
}

// Drag presses at one location, moves to another and releases, such as to reorder a list or move a slider.
func (s *Session) Drag(ctx context.Context, from, to Location, options ...DragOptions) error {
	if s.platform.computer() {
		return s.computerAgentUnavailable("Drag")
	}
	if len(options) > 1 {
		return failure(ErrInvalidArgument, "Drag accepts at most one options value.")
	}
	start, err := checkLocation(from)
	if err != nil {
		return err
	}
	end, err := checkLocation(to)
	if err != nil {
		return err
	}
	if start, err = s.toDevice(ctx, start); err != nil {
		return err
	}
	if end, err = s.toDevice(ctx, end); err != nil {
		return err
	}
	_, err = s.perform(ctx, deviceAction{kind: "drag", at: start, to: end, skipSettle: len(options) == 1 && skipSettle(options[0].Settle)}, "")
	return err
}

// PressKey presses a key on the focused element. iOS and Android take KeyEnter and KeyBackspace; Web and Mac
// computers take every Key constant and KeyOptions.Modifiers, with which a lowercase letter or digit also works. On a
// Mac computer ModifierMeta is Command.
func (s *Session) PressKey(ctx context.Context, key Key, options ...KeyOptions) error {
	if s.platform.computer() {
		return s.computerPressKey(ctx, key, options)
	}
	if len(options) > 1 {
		return failure(ErrInvalidArgument, "PressKey accepts at most one options value.")
	}
	var modifiers []KeyModifier
	if len(options) == 1 {
		modifiers = options[0].Modifiers
	}
	if err := checkKey(s.platform, key, modifiers); err != nil {
		return err
	}
	_, err := s.perform(ctx, deviceAction{kind: "key", key: key, modifiers: slices.Clone(modifiers), skipSettle: len(options) == 1 && skipSettle(options[0].Settle)}, "")
	return err
}

// Back goes back: browser history on Web, the back button on Android. iOS has no back button.
func (s *Session) Back(ctx context.Context) error {
	if s.platform.computer() {
		return s.computerAgentUnavailable("Back")
	}
	_, err := s.perform(ctx, deviceAction{kind: "back"}, "")
	return err
}

// GoHome goes to the home screen on iOS and Android. Not on Web.
func (s *Session) GoHome(ctx context.Context) error {
	if s.platform.computer() {
		return s.computerAgentUnavailable("GoHome")
	}
	if s.platform == Web {
		return failure(ErrNotAvailableOnPlatform, "GoHome is available only on iOS and Android sessions; on web, use OpenURL or Navigate to load a page.")
	}
	_, err := s.perform(ctx, deviceAction{kind: "go_home"}, "")
	return err
}

// OpenURL opens a URL or deep link on a device, or loads an http(s) URL in a browser.
func (s *Session) OpenURL(ctx context.Context, rawURL string) error {
	if s.platform.computer() {
		return s.computerAgentUnavailable("OpenURL")
	}
	if length := textLength(rawURL); length == 0 || length > 8192 {
		return failure(ErrInvalidArgument, "OpenURL takes a URL of 1 to 8192 characters.")
	}
	_, err := s.perform(ctx, deviceAction{kind: "open_url", url: rawURL}, "")
	return err
}

var bundleIDPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,255}$`)

// LaunchApp launches an installed app by bundle ID or package name on an iOS or Android session, including an iOS
// session opened inside a cloud Mac with computer.Open, for example LaunchApp(ctx, "com.apple.Preferences").
func (s *Session) LaunchApp(ctx context.Context, bundleID string) error {
	if s.platform.computer() {
		return s.computerAgentUnavailable("LaunchApp")
	}
	if s.platform == Web {
		return failure(ErrNotAvailableOnPlatform, "LaunchApp is available only on iOS and Android sessions; on web, use OpenURL or Navigate.")
	}
	if !bundleIDPattern.MatchString(bundleID) {
		return failure(ErrInvalidArgument, "LaunchApp takes a bundle ID or package name.")
	}
	return s.act(ctx, "launch", map[string]any{"bundle_id": bundleID})
}

// Locate asks Revyl's grounding model where an element is on the current screen, in screenshot pixels, without acting.
func (s *Session) Locate(ctx context.Context, target string) (Point, error) {
	if s.platform.computer() {
		return Point{}, computerLocateUnavailable()
	}
	at, err := checkLocation(Element(target))
	if err != nil {
		return Point{}, err
	}
	point, _, err := s.resolve(ctx, at, "")
	if err != nil {
		return Point{}, err
	}
	return s.toScreenshot(ctx, point)
}

// ScreenSize returns the screenshot's size in pixels, the space every coordinate uses.
func (s *Session) ScreenSize(ctx context.Context) (Size, error) {
	if s.platform.computer() {
		return s.computerScreenSize(ctx)
	}
	scale, err := s.readScreenshotSize(ctx, false)
	return scale.size, err
}

type screenshotScale struct{ size, device Size }

// readScreenshotSize returns the screenshot's size and the device size Revyl acts in. They differ on iOS, where
// Revyl acts in points and a screenshot has more pixels.
func (s *Session) readScreenshotSize(ctx context.Context, fresh bool) (screenshotScale, error) {
	if fresh {
		s.mu.Lock()
		size, fromHealth, scale := s.size, s.sizeFromHealth, s.screenshotScale
		s.size, s.sizeFromHealth, s.screenshotScale = nil, false, nil
		s.mu.Unlock()
		found, err := s.readScreenshotSize(ctx, false)
		if err != nil {
			s.mu.Lock()
			s.size, s.sizeFromHealth, s.screenshotScale = size, fromHealth, scale
			s.mu.Unlock()
		}
		return found, err
	}
	s.mu.Lock()
	cached := s.screenshotScale
	s.mu.Unlock()
	if cached != nil {
		return *cached, nil
	}
	device, err := s.readScreenSize(ctx)
	if err != nil {
		return screenshotScale{}, err
	}
	scale := screenshotScale{size: device, device: device}
	if s.platform == IOS {
		s.mu.Lock()
		fromHealth := s.sizeFromHealth
		s.mu.Unlock()
		if !fromHealth {
			return screenshotScale{}, failure(ErrActionFailed, "Revyl did not report this iOS screen's size in points, so Verify cannot map screenshot pixels to it and sent no action. See "+s.viewer)
		}
		shot, err := s.capture(ctx)
		if err != nil {
			return screenshotScale{}, err
		}
		scale.size = Size{Width: int(binary.BigEndian.Uint32(shot.png[16:20])), Height: int(binary.BigEndian.Uint32(shot.png[20:24]))}
	}
	s.mu.Lock()
	s.screenshotScale = &scale
	s.mu.Unlock()
	return scale, nil
}

func (s *Session) toDevice(ctx context.Context, at Location) (Location, error) {
	point, ok := at.(Point)
	if !ok {
		return at, nil
	}
	read := func(fresh bool) (*screenshotScale, error) {
		scale, err := s.readScreenshotSize(ctx, fresh)
		var verifyErr *Error
		if err != nil && s.platform != IOS && errors.As(err, &verifyErr) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		return &scale, nil
	}
	scale, err := read(false)
	if err == nil && scale != nil && (point.X >= scale.size.Width || point.Y >= scale.size.Height) {
		scale, err = read(true)
	}
	if err != nil {
		return nil, err
	}
	if scale == nil {
		return at, nil
	}
	if point.X >= scale.size.Width || point.Y >= scale.size.Height {
		return nil, failure(ErrInvalidArgument, fmt.Sprintf("(%d, %d) is outside the screenshot: X must be 0 to %d and Y 0 to %d, in screenshot pixels.", point.X, point.Y, scale.size.Width-1, scale.size.Height-1))
	}
	return Point{
		X: min(scale.device.Width-1, round(float64(point.X*scale.device.Width)/float64(scale.size.Width))),
		Y: min(scale.device.Height-1, round(float64(point.Y*scale.device.Height)/float64(scale.size.Height))),
	}, nil
}

func (s *Session) toScreenshot(ctx context.Context, point Point) (Point, error) {
	if s.platform != IOS {
		return point, nil
	}
	scale, err := s.readScreenshotSize(ctx, false)
	if err != nil {
		return Point{}, err
	}
	return Point{
		X: round(float64(point.X*scale.size.Width) / float64(scale.device.Width)),
		Y: round(float64(point.Y*scale.size.Height) / float64(scale.device.Height)),
	}, nil
}

func (s *Session) readScreenSize(ctx context.Context) (Size, error) {
	s.mu.Lock()
	size := s.size
	s.mu.Unlock()
	if size != nil {
		return *size, nil
	}
	found, fromHealth := Size{}, false
	if s.platform != Web {
		r, err := s.worker(ctx, http.MethodGet, "health", nil, true, 30*time.Second)
		if err != nil {
			return Size{}, err
		}
		var health struct {
			Width  float64 `json:"screen_width"`
			Height float64 `json:"screen_height"`
		}
		if err := decode(r, &health); err != nil {
			return Size{}, err
		}
		if health.Width > 0 && health.Height > 0 && health.Width == math.Trunc(health.Width) && health.Height == math.Trunc(health.Height) {
			found, fromHealth = Size{Width: int(health.Width), Height: int(health.Height)}, true
		}
	}
	if found.Width == 0 {
		shot, err := s.capture(ctx)
		if err != nil {
			return Size{}, err
		}
		found = Size{Width: int(binary.BigEndian.Uint32(shot.png[16:20])), Height: int(binary.BigEndian.Uint32(shot.png[20:24]))}
	}
	s.mu.Lock()
	s.size, s.sizeFromHealth = &found, fromHealth
	s.mu.Unlock()
	return found, nil
}

func (s *Session) capture(ctx context.Context) (screen, error) {
	r, err := s.worker(ctx, http.MethodGet, "screenshot", nil, true, 30*time.Second)
	if err != nil {
		return screen{}, err
	}
	if !validPNG(r.body) {
		return screen{}, failure(ErrActionFailed, "Revyl returned a screenshot that is not a PNG image.")
	}
	shot := screen{png: r.body}
	if s.platform == Web {
		shot.token = r.screenToken
	}
	return shot, nil
}

func (s *Session) perform(ctx context.Context, action deviceAction, screenToken string) (*Point, error) {
	switch action.kind {
	case "tap":
		if target, ok := action.at.(Element); ok && s.platform != Web {
			r, err := s.post(ctx, "tap_target", s.withSession(map[string]any{"target": string(target)}))
			if err != nil {
				return nil, err
			}
			var result struct {
				Success *bool    `json:"success"`
				Found   *bool    `json:"found"`
				X       *float64 `json:"x"`
				Y       *float64 `json:"y"`
				Error   *string  `json:"error"`
			}
			if err := decode(r, &result); err != nil {
				return nil, err
			}
			if result.Found != nil && !*result.Found {
				return nil, failure(ErrActionFailed, "Revyl could not find \""+string(target)+"\" on the screen.")
			}
			if result.Success == nil || !*result.Success || result.X == nil || result.Y == nil {
				return nil, failure(ErrActionFailed, "tap failed: "+orNoReason(result.Error))
			}
			return &Point{X: round(*result.X), Y: round(*result.Y)}, nil
		}
		point, token, err := s.resolve(ctx, action.at, screenToken)
		if err != nil {
			return nil, err
		}
		return &point, s.act(ctx, "tap", s.settleBody(pointBody(point, token, action.at), action))
	case "double_tap":
		point, token, err := s.resolve(ctx, action.at, screenToken)
		if err != nil {
			return nil, err
		}
		return &point, s.act(ctx, "double_tap", s.settleBody(pointBody(point, token, action.at), action))
	case "long_press":
		point, token, err := s.resolve(ctx, action.at, screenToken)
		if err != nil {
			return nil, err
		}
		body := pointBody(point, token, action.at)
		if action.durationMs != 0 {
			body["duration_ms"] = action.durationMs
		}
		return &point, s.act(ctx, "longpress", s.settleBody(body, action))
	case "type":
		point, token, err := s.resolve(ctx, action.at, screenToken)
		if err != nil {
			return nil, err
		}
		body := pointBody(point, token, action.at)
		body["text"], body["clear_first"] = action.text, action.clear
		return &point, s.act(ctx, "input", s.settleBody(body, action))
	case "select", "upload_file":
		point, token, err := s.resolve(ctx, action.at, screenToken)
		if err != nil {
			return nil, err
		}
		body := pointBody(point, token, action.at)
		if action.kind == "select" {
			body["option_label"] = action.text
		} else {
			body["file"] = action.file
		}
		return &point, s.act(ctx, action.kind, s.settleBody(body, action))
	case "type_focused":
		return nil, s.act(ctx, "input", s.settleBody(map[string]any{"text": action.text, "clear_first": action.clear}, action))
	case "drag":
		from, _, err := s.resolve(ctx, action.at, screenToken)
		if err != nil {
			return nil, err
		}
		to, _, err := s.resolve(ctx, action.to, screenToken)
		if err != nil {
			return nil, err
		}
		return nil, s.act(ctx, "drag", s.settleBody(map[string]any{"start_x": from.X, "start_y": from.Y, "end_x": to.X, "end_y": to.Y}, action))
	case "swipe":
		var point Point
		var token string
		var err error
		if action.at != nil {
			point, token, err = s.resolve(ctx, action.at, screenToken)
		} else {
			var size Size
			size, err = s.readScreenSize(ctx)
			point = Point{X: size.Width / 2, Y: size.Height / 2}
		}
		if err != nil {
			return nil, err
		}
		body := pointBody(point, token, action.at)
		direction := action.direction
		if s.platform == Web {
			direction = map[SwipeDirection]SwipeDirection{SwipeUp: SwipeDown, SwipeDown: SwipeUp, SwipeLeft: SwipeRight, SwipeRight: SwipeLeft}[direction]
		}
		body["direction"], body["duration_ms"] = string(direction), 500
		return nil, s.act(ctx, "swipe", s.settleBody(body, action))
	case "key":
		key := strings.ToUpper(string(action.key))
		if s.platform == Web {
			key = string(action.key)
			if wire, ok := webKey(action.key); ok {
				key = wire
			}
		}
		body := map[string]any{"key": key}
		if len(action.modifiers) > 0 {
			body["modifiers"] = action.modifiers
		}
		return nil, s.act(ctx, "key", s.settleBody(body, action))
	case "go_home":
		return nil, s.act(ctx, "go_home", map[string]any{})
	case "back":
		if s.platform == IOS {
			return nil, failure(ErrNotAvailableOnPlatform, "Back is not available on iOS; tap the on-screen back control.")
		}
		return nil, s.act(ctx, "back", map[string]any{})
	}
	if ctx.Err() != nil {
		return nil, contextError(ctx)
	}
	if lower := strings.ToLower(action.url); s.platform == Web && !strings.HasPrefix(lower, "http:") && !strings.HasPrefix(lower, "https:") {
		return nil, failure(ErrInvalidArgument, "On web, OpenURL takes an http(s) URL; deep links such as myapp://orders/42 open only on iOS and Android.")
	}
	if s.platform == Web {
		return nil, s.uncertain(ctx, "open_url", s.Navigate(ctx, action.url))
	}
	return nil, s.act(ctx, "open_url", map[string]any{"url": action.url})
}

func (s *Session) resolve(ctx context.Context, at Location, screenToken string) (Point, string, error) {
	if point, ok := at.(Point); ok {
		return point, screenToken, nil
	}
	target := string(at.(Element))
	body := s.withSession(map[string]any{"target": target})
	if screenToken != "" {
		body["screen_token"] = screenToken
	}
	r, err := s.post(ctx, "resolve_target", body)
	if err != nil {
		return Point{}, "", err
	}
	var result struct {
		Found       *bool    `json:"found"`
		X           *float64 `json:"x"`
		Y           *float64 `json:"y"`
		Error       *string  `json:"error"`
		ScreenToken *string  `json:"screen_token"`
	}
	if err := decode(r, &result); err != nil {
		return Point{}, "", err
	}
	if result.Found == nil || !*result.Found || result.X == nil || result.Y == nil {
		detail := ""
		if result.Error != nil && *result.Error != "" && s.platform != Web {
			detail = ": " + *result.Error
		}
		return Point{}, "", failure(ErrActionFailed, "Revyl could not find \""+target+"\" on the screen"+detail+".")
	}
	token := ""
	if result.ScreenToken != nil {
		token = *result.ScreenToken
	}
	return Point{X: round(*result.X), Y: round(*result.Y)}, token, nil
}

func (s *Session) act(ctx context.Context, action string, body map[string]any) error {
	r, err := s.post(ctx, action, body)
	if err != nil {
		return err
	}
	var result struct {
		Success *bool   `json:"success"`
		Error   *string `json:"error"`
	}
	if err := decode(r, &result); err != nil {
		return err
	}
	if result.Success == nil || !*result.Success {
		return failure(ErrActionFailed, fmt.Sprintf("%s failed on the %s session: %s. See %s", action, s.platform, orNoReason(result.Error), s.viewer))
	}
	return nil
}

// post sends a device action once. A mutating action cut off by the caller's deadline may have been applied,
// so it reports ACTION_UNCERTAIN rather than a timeout.
func (s *Session) post(ctx context.Context, action string, body map[string]any) (response, error) {
	if ctx.Err() != nil {
		return response{}, contextError(ctx)
	}
	timeout := 30 * time.Second
	if action == "upload_file" {
		timeout = 2 * time.Minute
	}
	r, err := s.worker(ctx, http.MethodPost, action, body, false, timeout)
	if action == "resolve_target" {
		return r, err
	}
	return r, s.uncertain(ctx, action, err)
}

func (s *Session) uncertain(ctx context.Context, action string, err error) error {
	if err != nil && ctx.Err() != nil && errors.Is(err, ErrTimeout) {
		return &Error{Code: ErrActionUncertain, Message: "The step deadline passed while " + action + " was in flight, so it may have been applied. Verify did not repeat it. See " + s.viewer, Cause: err}
	}
	return err
}

// settleBody asks the web runtime to return without waiting for the page to settle. Only Web waits, so iOS and
// Android never get the field.
func (s *Session) settleBody(body map[string]any, action deviceAction) map[string]any {
	if action.skipSettle && s.platform == Web {
		body["skip_settle"] = true
	}
	return body
}

func (s *Session) withSession(body map[string]any) map[string]any {
	if s.id != "" {
		body["session_id"] = s.id
	}
	return body
}

func pointBody(point Point, screenToken string, at Location) map[string]any {
	body := map[string]any{"x": point.X, "y": point.Y}
	if screenToken != "" {
		body["screen_token"] = screenToken
	}
	if target, ok := at.(Element); ok {
		body["target"] = string(target)
	}
	return body
}

func orNoReason(reason *string) string {
	if reason == nil {
		return "no reason given"
	}
	return *reason
}

func round(value float64) int { return int(math.Floor(value + 0.5)) }
