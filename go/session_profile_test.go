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
	profileProjectID  = "11111111-1111-4111-8111-111111111111"
	profileIOSAppID   = "22222222-2222-4222-8222-222222222222"
	profileAndroidID  = "33333333-3333-4333-8333-333333333333"
	profileSession    = "session:\n  default_profile: signed-in\n  profiles:\n    signed-in:\n      script: sign-in\n"
	storedConfigPath  = "/api/v1/app-configs/read"
	profileStartPath  = "/api/v1/execution/start_device"
	flatProfileConfig = "version: 2\nframework: android\napp_id: " + profileAndroidID + "\n" + profileSession
)

type profileRequest struct {
	path string
	body map[string]any
}

// profileBackend answers the stored config read with stored and refuses every start, recording both. Its capabilities say it
// takes an app as a session profile source only when acceptsAppID is set; otherwise it has no capabilities route.
func profileBackend(t *testing.T, storedStatus int, stored string, acceptsAppID ...bool) (verify.OpenOptions, func() []profileRequest) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("REVYL_API_KEY", "test-token")
	var mu sync.Mutex
	var requests []profileRequest
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/api/v1/app-configs/capabilities" {
			if len(acceptsAppID) == 0 {
				w.WriteHeader(404)
				return
			}
			_, _ = w.Write([]byte(`{"session_profile_source_accepts_app_id":true}`))
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		requests = append(requests, profileRequest{r.URL.Path, body})
		mu.Unlock()
		if r.URL.Path == storedConfigPath {
			w.WriteHeader(storedStatus)
			_, _ = w.Write([]byte(stored))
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

func TestSessionProfileSourceOfConfigWithoutProjectID(t *testing.T) {
	target := verify.Target{Platform: verify.Android, AppID: profileAndroidID}
	storedProject := `{"config_version":1,"document":{"project":{"id":"` + profileProjectID + `"}}}`

	t.Run("version 1 config sends project.id without asking Revyl", func(t *testing.T) {
		profileCheckout(t, "project:\n  id: "+profileProjectID+"\n"+profileSession)
		options, requests := profileBackend(t, 500, `{}`)
		options.Profile = "signed-in"

		_, _ = verify.Open(context.Background(), target, options)

		recorded := requests()
		source, _ := startOf(t, recorded)["session_profile_source"].(map[string]any)
		if source["project_id"] != profileProjectID || recorded[0].path == storedConfigPath {
			t.Fatalf("source = %v, first request = %s", source, recorded[0].path)
		}
	})

	t.Run("version 2 config with platform blocks resolves through the stored config", func(t *testing.T) {
		profileCheckout(t, "version: 2\nframework: expo\nios:\n  app_id: "+profileIOSAppID+"\nandroid:\n  app_id: "+profileAndroidID+"\n"+profileSession)
		options, requests := profileBackend(t, 200, storedProject)
		options.Profile = "signed-in"

		_, _ = verify.Open(context.Background(), target, options)

		recorded := requests()
		read := recorded[0]
		appIDs, _ := read.body["app_ids"].([]any)
		if read.path != storedConfigPath || len(appIDs) != 2 || appIDs[0] != profileIOSAppID || appIDs[1] != profileAndroidID || read.body["config_version"] != float64(1) {
			t.Fatalf("stored config read = %+v", read)
		}
		source, _ := startOf(t, recorded)["session_profile_source"].(map[string]any)
		if source["project_id"] != profileProjectID {
			t.Fatalf("source = %v", source)
		}
	})

	t.Run("version 2 config sends its app to a backend that takes one", func(t *testing.T) {
		profileCheckout(t, flatProfileConfig)
		options, requests := profileBackend(t, 500, `{}`, true)
		options.Profile = "signed-in"

		_, _ = verify.Open(context.Background(), target, options)

		recorded := requests()
		source, _ := startOf(t, recorded)["session_profile_source"].(map[string]any)
		if _, sent := source["project_id"]; sent || source["app_id"] != profileAndroidID || recorded[0].path == storedConfigPath {
			t.Fatalf("source = %v, first request = %s", source, recorded[0].path)
		}
	})

	t.Run("explicit profile fails when Revyl stores no project", func(t *testing.T) {
		profileCheckout(t, flatProfileConfig)
		options, requests := profileBackend(t, 404, `{"detail":"Not Found"}`)
		options.Profile = "signed-in"

		_, err := verify.Open(context.Background(), target, options)

		if !errors.Is(err, verify.ErrConfigInvalid) || !strings.Contains(err.Error(), "connected repository") {
			t.Fatalf("Open() error = %v", err)
		}
		if recorded := requests(); len(recorded) != 1 {
			t.Fatalf("requests = %+v, want only the stored config read", recorded)
		}
	})

	t.Run("default profile is skipped when Revyl stores no project", func(t *testing.T) {
		profileCheckout(t, flatProfileConfig)
		options, requests := profileBackend(t, 200, `{"config_version":2,"document":{}}`)
		var notices []string
		options.Log = func(line string) { notices = append(notices, line) }

		_, _ = verify.Open(context.Background(), target, options)

		start := startOf(t, requests())
		if _, sent := start["session_profile"]; sent {
			t.Fatalf("start carried a session profile: %v", start)
		}
		if len(notices) == 0 || !strings.Contains(notices[0], "Skipping default session profile signed-in") {
			t.Fatalf("notices = %v", notices)
		}
	})
}
