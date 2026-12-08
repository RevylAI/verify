package verify_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	verify "github.com/RevylAI/verify/go"
)

const (
	profileProjectID    = "11111111-1111-4111-8111-111111111111"
	profileIOSAppID     = "22222222-2222-4222-8222-222222222222"
	profileAndroidID    = "33333333-3333-4333-8333-333333333333"
	profileSession      = "session:\n  default_profile: signed-in\n  profiles:\n    signed-in:\n      script: sign-in\n"
	capabilitiesPath    = "/api/v1/app-configs/capabilities"
	profileStartPath    = "/api/v1/execution/start_device"
	flatProfileConfig   = "framework: android\napp_id: " + profileAndroidID + "\n" + profileSession
	blockProfileConfig  = "framework: expo\nios:\n  app_id: " + profileIOSAppID + "\nandroid:\n  app_id: " + profileAndroidID + "\n" + profileSession
	capabilitiesTakeApp = `{"supported_config_versions":[1,2],"session_profile_source_accepts_app_id":true}`
)

type profileRequest struct {
	path string
	body map[string]any
}

// profileBackend answers the capabilities route with the given status and body and refuses every start, recording both.
func profileBackend(t *testing.T, capabilitiesStatus int, capabilities string) (verify.OpenOptions, func() []profileRequest) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("REVYL_API_KEY", "test-token")
	var mu sync.Mutex
	var requests []profileRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		requests = append(requests, profileRequest{r.URL.Path, body})
		mu.Unlock()
		if r.URL.Path == capabilitiesPath {
			w.WriteHeader(capabilitiesStatus)
			_, _ = w.Write([]byte(capabilities))
			return
		}
		w.WriteHeader(400)
		_, _ = w.Write([]byte(`{"detail":"start refused by the test"}`))
	}))
	t.Cleanup(server.Close)
	return verify.OpenOptions{BackendURL: server.URL, AppURL: "https://viewer.test", HTTPClient: server.Client()}, func() []profileRequest {
		mu.Lock()
		defer mu.Unlock()
		return append([]profileRequest(nil), requests...)
	}
}

func profileCheckout(t *testing.T, config string) {
	t.Helper()
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, ".revyl"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".revyl", "config.yaml"), []byte(config), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Chdir(root)
}

func startOf(t *testing.T, requests []profileRequest) map[string]any {
	t.Helper()
	for _, request := range requests {
		if request.path == profileStartPath {
			return request.body
		}
	}
	t.Fatalf("no start request among %d requests", len(requests))
	return nil
}

func TestSessionProfileSourceOfCurrentFormatConfig(t *testing.T) {
	target := verify.Target{Platform: verify.Android, AppID: profileAndroidID}

	t.Run("sends project.id without asking Revyl, whatever it supports", func(t *testing.T) {
		profileCheckout(t, "project:\n  id: "+profileProjectID+"\n"+profileSession)
		options, requests := profileBackend(t, 200, capabilitiesTakeApp)
		options.Profile = "signed-in"

		_, _ = verify.Open(context.Background(), target, options)

		recorded := requests()
		source, _ := startOf(t, recorded)["session_profile_source"].(map[string]any)
		if _, sent := source["app_id"]; sent || source["project_id"] != profileProjectID || recorded[0].path == capabilitiesPath {
			t.Fatalf("source = %v, first request = %s", source, recorded[0].path)
		}
	})

	t.Run("build.framework without project.id keeps the project.id error", func(t *testing.T) {
		profileCheckout(t, "build:\n  framework: expo\n"+profileSession)
		options, requests := profileBackend(t, 200, capabilitiesTakeApp)
		options.Profile = "signed-in"

		_, err := verify.Open(context.Background(), target, options)

		if !errors.Is(err, verify.ErrConfigInvalid) || !strings.Contains(err.Error(), "project.id must be your Revyl project's UUID") {
			t.Fatalf("Open() error = %v", err)
		}
		if recorded := requests(); len(recorded) != 0 {
			t.Fatalf("requests = %+v, want none", recorded)
		}
	})
}

func TestSessionProfileSourceOfNewFormatConfig(t *testing.T) {
	android := verify.Target{Platform: verify.Android, AppID: profileAndroidID}
	ios := verify.Target{Platform: verify.IOS, AppID: profileIOSAppID}

	for _, tc := range []struct {
		name, config, profile, appID string
		target                       verify.Target
	}{
		{"flat config sends its app", flatProfileConfig, "signed-in", profileAndroidID, android},
		{"platform blocks send the Android app to an Android start", blockProfileConfig, "signed-in", profileAndroidID, android},
		{"platform blocks send the iOS app to an iOS start", blockProfileConfig, "signed-in", profileIOSAppID, ios},
		{"the config's default profile sends the app of the platform being started", blockProfileConfig, "", profileAndroidID, android},
		{"a version key is accepted and ignored", "version: 2\n" + blockProfileConfig, "signed-in", profileAndroidID, android},
	} {
		t.Run(tc.name, func(t *testing.T) {
			profileCheckout(t, tc.config)
			options, requests := profileBackend(t, 200, capabilitiesTakeApp)
			options.Profile = tc.profile

			_, _ = verify.Open(context.Background(), tc.target, options)

			recorded := requests()
			start := startOf(t, recorded)
			source, _ := start["session_profile_source"].(map[string]any)
			if _, sent := source["project_id"]; sent || source["app_id"] != tc.appID || recorded[0].path != capabilitiesPath {
				t.Fatalf("source = %v, first request = %s", source, recorded[0].path)
			}
			if named, _ := start["session_profile"].(map[string]any); named["name"] != "signed-in" {
				t.Fatalf("session_profile = %v", start["session_profile"])
			}
		})
	}

	for _, tc := range []struct {
		name, config, named string
		target              verify.Target
	}{
		{"only an iOS block, started on Android", "framework: expo\nios:\n  app_id: " + profileIOSAppID + "\n" + profileSession, "Android", android},
		{"flat iOS config started on Android", "framework: ios\napp_id: " + profileIOSAppID + "\n" + profileSession, "Android", android},
		{"config that names no app", profileSession, "iOS", ios},
		{"config that names no app, started on a Mac", profileSession, "", verify.Target{Platform: verify.Mac}},
	} {
		for _, profile := range []string{"signed-in", ""} {
			t.Run("no app: "+tc.name+", profile "+profile, func(t *testing.T) {
				profileCheckout(t, tc.config)
				options, requests := profileBackend(t, 200, capabilitiesTakeApp)
				options.Profile = profile

				_, err := verify.Open(context.Background(), tc.target, options)

				forNamed := ""
				if tc.named != "" {
					forNamed = " for " + tc.named
				}
				want := "this config has no app" + forNamed + ", so session profile \"signed-in\" cannot be used. Run 'revyl init' to create one"
				if !errors.Is(err, verify.ErrConfigInvalid) || !strings.Contains(err.Error(), want) {
					t.Fatalf("Open() error = %v", err)
				}
				if recorded := requests(); len(recorded) != 0 {
					t.Fatalf("requests = %+v, want none", recorded)
				}
			})
		}
	}

	for _, tc := range []struct{ name, config, profile, appID string }{
		{"two apps send the first, iOS before Android", blockProfileConfig, "signed-in", profileIOSAppID},
		{"two apps send the first for the config's default profile", blockProfileConfig, "", profileIOSAppID},
		{"flat config sends its one app", flatProfileConfig, "signed-in", profileAndroidID},
	} {
		t.Run("Mac start: "+tc.name, func(t *testing.T) {
			profileCheckout(t, tc.config)
			options, requests := profileBackend(t, 200, capabilitiesTakeApp)
			options.Profile = tc.profile

			_, _ = verify.Open(context.Background(), verify.Target{Platform: verify.Mac}, options)

			for _, request := range requests() {
				if request.path != "/api/v1/computer-runs" {
					continue
				}
				source, _ := request.body["session_profile_source"].(map[string]any)
				if _, sent := source["project_id"]; sent || source["app_id"] != tc.appID {
					t.Fatalf("source = %v", source)
				}
				return
			}
			t.Fatalf("no computer start among %+v", requests())
		})
	}

	t.Run("config that names no app starts when no profile is asked for", func(t *testing.T) {
		profileCheckout(t, profileSession)
		options, requests := profileBackend(t, 200, capabilitiesTakeApp)
		options.Profile = "none"

		_, _ = verify.Open(context.Background(), ios, options)

		if _, sent := startOf(t, requests())["session_profile"]; sent {
			t.Fatal("start carried a session profile")
		}
	})

	for _, tc := range []struct {
		name   string
		status int
		body   string
	}{
		{"has no capabilities route", 404, `{"detail":"Not Found"}`},
		{"doesn't report the capability", 200, `{"supported_config_versions":[1,2]}`},
		{"reports the capability as false", 200, `{"session_profile_source_accepts_app_id":false}`},
	} {
		for _, profile := range []string{"signed-in", ""} {
			t.Run("backend that "+tc.name+", profile "+profile, func(t *testing.T) {
				profileCheckout(t, flatProfileConfig)
				options, requests := profileBackend(t, tc.status, tc.body)
				options.Profile = profile

				_, err := verify.Open(context.Background(), android, options)

				if !errors.Is(err, verify.ErrConfigInvalid) || !strings.Contains(err.Error(), "this Revyl backend doesn't take an app as a session profile's source yet") {
					t.Fatalf("Open() error = %v", err)
				}
				if recorded := requests(); len(recorded) != 1 || recorded[0].path != capabilitiesPath {
					t.Fatalf("requests = %+v, want only the capabilities read", recorded)
				}
			})
		}
	}

	t.Run("a failed capabilities request is not a config error", func(t *testing.T) {
		profileCheckout(t, flatProfileConfig)
		options, requests := profileBackend(t, 400, `{"detail":"bad request"}`)
		options.Profile = "signed-in"

		_, err := verify.Open(context.Background(), android, options)

		if err == nil || errors.Is(err, verify.ErrConfigInvalid) {
			t.Fatalf("Open() error = %v", err)
		}
		if recorded := requests(); len(recorded) != 1 {
			t.Fatalf("requests = %+v, want only the capabilities read", recorded)
		}
	})
}
