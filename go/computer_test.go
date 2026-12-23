package verify_test

import (
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	verify "github.com/RevylAI/verify/go"
)

const computerPath = "/api/v1/computer-runs"

type screenshotTransport func(*http.Request) (*http.Response, error)

func (transport screenshotTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	return transport(request)
}

func openScreenshotComputer(t *testing.T, expiry time.Duration, screenshot func(*http.Request) (int, any, error)) (*verify.Session, *int) {
	t.Helper()
	t.Setenv("REVYL_API_KEY", "test-token")
	stops := 0
	transport := screenshotTransport(func(r *http.Request) (*http.Response, error) {
		status := 200
		var body any
		switch {
		case r.URL.Path == computerPath && r.Method == "POST":
			var request map[string]string
			if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
				return nil, err
			}
			report := map[string]any{"computer_session_id": request["computer_session_id"], "state": "active"}
			if expiry > 0 {
				report["expires_at"] = time.Now().Add(expiry).Format(time.RFC3339Nano)
			}
			body = report
		case strings.HasSuffix(r.URL.Path, "/stop") && r.Method == "POST":
			stops++
			id := strings.Split(strings.TrimPrefix(r.URL.Path, computerPath+"/"), "/")[0]
			body = map[string]any{"computer_session_id": id, "state": "stopped", "release": "confirmed"}
		case strings.HasSuffix(r.URL.Path, "/screen/screenshot") && r.Method == "GET":
			var err error
			status, body, err = screenshot(r)
			if err != nil {
				return nil, err
			}
		default:
			t.Fatalf("unexpected computer request: %s %s", r.Method, r.URL.Path)
		}
		data, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		return &http.Response{StatusCode: status, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(data))}, nil
	})
	s, err := verify.Open(context.Background(), verify.Target{Platform: verify.Linux}, verify.OpenOptions{BackendURL: "https://revyl.test", HTTPClient: &http.Client{Transport: transport}})
	if err != nil {
		t.Fatal(err)
	}
	return s, &stops
}

func TestComputerScreenshotStartupRetry(t *testing.T) {
	for _, tc := range []struct {
		status int
		code   string
		field  string
	}{
		{409, "screen_starting", "detail"},
		{409, "screen_unavailable", "detail"},
		{503, "screen_unavailable", "detail"},
		{503, "screen_unavailable", "message"},
		{503, "screen_unavailable", "error"},
	} {
		t.Run(fmt.Sprintf("%d/%s/%s", tc.status, tc.code, tc.field), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var times []time.Time
				s, _ := openScreenshotComputer(t, 0, func(*http.Request) (int, any, error) {
					times = append(times, time.Now())
					if len(times) < 5 {
						return tc.status, map[string]string{tc.field: tc.code}, nil
					}
					return 200, map[string]any{"width": 1280, "height": 800, "png": base64.StdEncoding.EncodeToString(testPNG())}, nil
				})
				defer s.Close(context.Background())
				data, err := s.Screenshot(context.Background())
				if err != nil || !bytes.Equal(data, testPNG()) {
					t.Fatalf("screenshot: %v", err)
				}
				want := []time.Duration{0, 500 * time.Millisecond, 1500 * time.Millisecond, 3500 * time.Millisecond, 5500 * time.Millisecond}
				if len(times) != len(want) {
					t.Fatalf("got %d attempts", len(times))
				}
				for i, when := range times {
					if when.Sub(times[0]) != want[i] {
						t.Fatalf("attempt %d delay = %s", i, when.Sub(times[0]))
					}
				}
			})
		})
	}
}

func TestComputerScreenshotFixedStartupWindow(t *testing.T) {
	for _, firstCallAfter := range []time.Duration{0, 29 * time.Second, 31 * time.Second} {
		t.Run(firstCallAfter.String(), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				attempts := 0
				ready := false
				s, _ := openScreenshotComputer(t, 0, func(*http.Request) (int, any, error) {
					attempts++
					if ready {
						return 200, map[string]any{"width": 1280, "height": 800, "png": base64.StdEncoding.EncodeToString(testPNG())}, nil
					}
					return 503, map[string]string{"detail": "screen_unavailable"}, nil
				})
				defer s.Close(context.Background())
				activeAt := time.Now()
				time.Sleep(firstCallAfter)
				_, err := s.Screenshot(context.Background())
				requireCode(t, err, verify.ErrSessionBusy)
				if !strings.Contains(err.Error(), "desktop is not ready") || time.Since(activeAt) != max(30*time.Second, firstCallAfter) {
					t.Fatalf("wrong readiness bound: %s, %v", time.Since(activeAt), err)
				}
				before := attempts
				_, err = s.Screenshot(context.Background())
				requireCode(t, err, verify.ErrSessionBusy)
				if attempts != before+1 || time.Since(activeAt) != max(30*time.Second, firstCallAfter) {
					t.Fatal("successive screenshot reset the startup window")
				}
				ready = true
				if _, err := s.Screenshot(context.Background()); err != nil {
					t.Fatalf("ready screenshot after window: %v", err)
				}
			})
		})
	}
}

func TestComputerScreenshotHealthyRequestNearStartupDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s, _ := openScreenshotComputer(t, 0, func(r *http.Request) (int, any, error) {
			time.Sleep(500 * time.Millisecond)
			if r.Context().Err() != nil {
				return 0, nil, r.Context().Err()
			}
			return 200, map[string]any{"width": 1280, "height": 800, "png": base64.StdEncoding.EncodeToString(testPNG())}, nil
		})
		defer s.Close(context.Background())
		time.Sleep(29999 * time.Millisecond)
		if _, err := s.Screenshot(context.Background()); err != nil {
			t.Fatalf("healthy screenshot was clipped to startup window: %v", err)
		}
	})
}

func TestComputerScreenshotStartupDeadlineCancelsRetryRequest(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		attempts := 0
		s, _ := openScreenshotComputer(t, 0, func(r *http.Request) (int, any, error) {
			attempts++
			if attempts == 1 {
				return 503, map[string]string{"detail": "screen_unavailable"}, nil
			}
			<-r.Context().Done()
			return 0, nil, r.Context().Err()
		})
		defer s.Close(context.Background())
		began := time.Now()
		_, err := s.Screenshot(context.Background())
		requireCode(t, err, verify.ErrSessionBusy)
		if attempts != 2 || time.Since(began) != 30*time.Second {
			t.Fatalf("retry request exceeded window: attempts=%d, elapsed=%s", attempts, time.Since(began))
		}
	})
}

func TestComputerScreenshotDoesNotRetryOtherFailures(t *testing.T) {
	for _, tc := range []struct {
		status int
		body   any
	}{
		{503, map[string]string{"detail": "screen_starting"}},
		{502, map[string]string{"detail": "screen_unavailable"}},
		{500, map[string]string{"detail": "screen_unavailable"}},
		{503, map[string]string{"detail": "unrelated"}},
		{409, map[string]string{"detail": "screen_unavailable later"}},
		{409, map[string]any{"detail": []string{"screen_unavailable"}}},
		{409, map[string]any{"detail": map[string]string{"code": "screen_unavailable"}}},
		{503, map[string]string{"code": "screen_unavailable"}},
		{401, map[string]string{"detail": "screen_unavailable"}},
		{404, map[string]string{"detail": "run_closed"}},
		{0, nil},
	} {
		t.Run(fmt.Sprintf("%d/%v", tc.status, tc.body), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				attempts := 0
				s, _ := openScreenshotComputer(t, 0, func(*http.Request) (int, any, error) {
					attempts++
					if tc.status == 0 {
						return 0, nil, errors.New("private transport failure")
					}
					return tc.status, tc.body, nil
				})
				defer s.Close(context.Background())
				before := time.Now()
				_, err := s.Screenshot(context.Background())
				if err == nil || attempts != 1 || !time.Now().Equal(before) || strings.Contains(err.Error(), "private") {
					t.Fatalf("unexpected retry or error: attempts=%d, err=%v", attempts, err)
				}
			})
		})
	}
}

func TestComputerScreenshotRetryCancellation(t *testing.T) {
	for _, mode := range []string{"cancel", "deadline", "close", "expiry"} {
		t.Run(mode, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				attempts := 0
				expiry := time.Duration(0)
				if mode == "expiry" {
					expiry = 750 * time.Millisecond
				}
				s, stops := openScreenshotComputer(t, expiry, func(*http.Request) (int, any, error) {
					attempts++
					return 409, map[string]string{"detail": "screen_starting"}, nil
				})
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				if mode == "deadline" {
					var stop context.CancelFunc
					ctx, stop = context.WithTimeout(ctx, 750*time.Millisecond)
					defer stop()
				}
				done := make(chan error, 1)
				go func() { _, err := s.Screenshot(ctx); done <- err }()
				synctest.Wait()
				time.Sleep(750 * time.Millisecond)
				if mode == "close" {
					if err := s.Close(context.Background()); err != nil {
						t.Fatal(err)
					}
				} else if mode == "cancel" {
					cancel()
				}
				err := <-done
				requireCode(t, err, verify.ErrTimeout)
				cause := context.Canceled
				if mode == "deadline" || mode == "expiry" {
					cause = context.DeadlineExceeded
				}
				if !errors.Is(err, cause) || attempts != 2 {
					t.Fatalf("cancellation lost cause or retried: attempts=%d, err=%v", attempts, err)
				}
				if err := s.Close(context.Background()); err != nil || *stops != 1 {
					t.Fatalf("close was replayed or failed: stops=%d, err=%v", *stops, err)
				}
			})
		})
	}
}

func newComputerFake(t *testing.T, handler func(*fakeRevyl, http.ResponseWriter, *http.Request, map[string]any) bool) *fakeRevyl {
	t.Helper()
	f := newFake(t)
	data, err := os.ReadFile(filepath.Join(testdata, "computer-contract.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &f.fixtures); err != nil {
		t.Fatal(err)
	}
	f.handler = func(w http.ResponseWriter, r *http.Request, body map[string]any) bool {
		if handler != nil && handler(f, w, r, body) {
			return true
		}
		parts := strings.Split(strings.TrimPrefix(r.URL.Path, computerPath), "/")
		id := ""
		if len(parts) > 1 {
			id = parts[1]
		}
		switch {
		case r.Method == "POST" && r.URL.Path == computerPath:
			result := f.fixture("active")
			result["computer_session_id"] = body["computer_session_id"]
			writeJSON(w, 200, result)
		case r.Method == "POST" && r.URL.Path == computerPath+"/"+id+"/stop":
			result := f.fixture("stopped")
			result["computer_session_id"] = id
			writeJSON(w, 200, result)
		case r.Method == "GET" && (r.URL.Path == computerPath+"/"+id+"/report" || r.URL.Path == computerPath+"/"+id):
			result := f.fixture("active")
			result["computer_session_id"] = id
			writeJSON(w, 200, result)
		case r.Method == "POST" && r.URL.Path == computerPath+"/"+id+"/operations":
			writeComputerOperation(f, w, body, f.fixture("exec"))
		case r.Method == "GET" && r.URL.Path == computerPath+"/"+id+"/screen/screenshot":
			writeJSON(w, 200, map[string]any{"width": 1280, "height": 800, "png": base64.StdEncoding.EncodeToString(testPNG())})
		default:
			return false
		}
		return true
	}
	return f
}

func operationID(session, request string) string {
	namespace, err := hex.DecodeString(strings.ReplaceAll(session, "-", ""))
	if err != nil || len(namespace) != 16 {
		panic("invalid test session UUID")
	}
	hash := sha1.New()
	_, _ = hash.Write(namespace)
	_, _ = hash.Write([]byte(request))
	id := hash.Sum(nil)[:16]
	id[6] = id[6]&0x0f | 0x50
	id[8] = id[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}

func writeComputerOperation(f *fakeRevyl, w http.ResponseWriter, body map[string]any, execution any) {
	result := f.fixture("operation")
	result["computer_session_id"] = body["computer_session_id"]
	result["operation_id"] = operationID(body["computer_session_id"].(string), body["request_id"].(string))
	result["execution"] = execution
	writeJSON(w, 200, result)
}

func operationResult(result map[string]any) map[string]any {
	return map[string]any{"outcome": "succeeded", "result": result}
}

func TestComputerLifecycleAndExec(t *testing.T) {
	f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
		if r.Method != "POST" || !strings.HasSuffix(r.URL.Path, "/steps") {
			return false
		}
		writeJSON(w, 409, map[string]any{"detail": "step_engine_unavailable"})
		return true
	})
	s := f.open(verify.Target{Platform: verify.Mac})
	create := f.calls("POST", computerPath)
	if len(create) != 1 || !reflectMaps(create[0].Body, map[string]any{"computer_session_id": s.ID(), "os": "macos"}) {
		t.Fatal("incorrect computer create body")
	}
	if s.ViewerURL() != "https://viewer.test/sessions/"+s.ID()+"?kind=computer" {
		t.Fatal("incorrect computer viewer URL")
	}
	result, err := s.Exec(context.Background(), []string{"printf", "%s", "a b"}, verify.ExecOptions{Stdin: []byte("input"), Timeout: 300 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if result.ExitCode != 0 || result.Stdout != "ok\n" || result.Stderr != "" {
		t.Fatalf("incorrect exec result: %#v", result)
	}
	calls := f.calls("POST", computerPath+"/"+s.ID()+"/operations")
	if len(calls) != 1 {
		t.Fatal("exec submission count is not one")
	}
	want := map[string]any{"kind": "exec", "argv_b64": []any{"cHJpbnRm", "JXM=", "YSBi"}, "stdin": "aW5wdXQ=", "timeout_ms": float64(300000)}
	if !reflectMaps(calls[0].Body["command"].(map[string]any), want) || calls[0].Header.Get("Prefer") != "respond-async" {
		t.Fatalf("incorrect exec command: %#v", calls[0].Body)
	}
	if calls[0].Header.Get("X-Revyl-Client") != "verify" || calls[0].Body["computer_session_id"] != s.ID() {
		t.Fatal("missing computer attribution or identity")
	}
	fixture := f.fixture("uuidV5")
	if operationID(fixture["session_id"].(string), fixture["request_id"].(string)) != fixture["operation_id"] {
		t.Fatal("test UUIDv5 calculation does not match shared fixture")
	}
	request := calls[0].Body["request_id"].(string)
	if len(request) != 36 || request[14] != '4' || !strings.ContainsRune("89ab", rune(request[19])) {
		t.Fatal("request ID is not a UUIDv4")
	}
	if _, err := s.Instruction(context.Background(), "Open settings"); !errors.Is(err, verify.ErrNotAvailableOnPlatform) {
		t.Fatalf("Mac instruction error = %v", err)
	}
	if _, err := s.Validation(context.Background(), "Settings visible", verify.ValidationOptions{Soft: true}); !errors.Is(err, verify.ErrNotAvailableOnPlatform) {
		t.Fatalf("Mac validation error = %v", err)
	}
	if len(f.calls("POST", computerPath+"/"+s.ID()+"/operations")) != 1 {
		t.Fatal("unsupported agent step reached server")
	}
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := s.Close(context.Background()); err != nil {
				t.Errorf("close: %v", err)
			}
		}()
	}
	wg.Wait()
	if len(f.calls("POST", computerPath+"/"+s.ID()+"/stop")) != 1 {
		t.Fatal("computer stop was replayed")
	}
	_, err = s.Exec(context.Background(), []string{"true"})
	requireCode(t, err, verify.ErrSessionEnded)
}

func reflectMaps(a, b map[string]any) bool {
	x, _ := json.Marshal(a)
	y, _ := json.Marshal(b)
	return bytes.Equal(x, y)
}

func TestComputerNonzeroExit(t *testing.T) {
	f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
		if !strings.HasSuffix(r.URL.Path, "/operations") {
			return false
		}
		writeComputerOperation(f, w, body, f.fixture("nonzero"))
		return true
	})
	s := f.open(verify.Target{Platform: verify.Mac})
	_, err := s.Exec(context.Background(), []string{"false"})
	requireCode(t, err, verify.ErrCommandFailed)
	var sdkError *verify.Error
	if !errors.As(err, &sdkError) || sdkError.ExecResult == nil || sdkError.ExecResult.ExitCode != 7 || sdkError.ExecResult.Stderr != "no" {
		t.Fatal("command error lost exit details")
	}
	check := false
	result, err := s.Exec(context.Background(), []string{"false"}, verify.ExecOptions{Check: &check})
	if err != nil || result.ExitCode != 7 || result.Stderr != "no" {
		t.Fatalf("unchecked exit = %#v, %v", result, err)
	}
}

func TestComputerAsyncNoReplay(t *testing.T) {
	var submitted map[string]any
	polls := 0
	f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
		if strings.HasSuffix(r.URL.Path, "/operations") {
			submitted = body
			writeJSON(w, 202, nil)
			return true
		}
		if strings.Contains(r.URL.Path, "/operations/") {
			polls++
			expected := operationID(submitted["computer_session_id"].(string), submitted["request_id"].(string))
			if !strings.HasSuffix(r.URL.Path, "/"+expected) {
				t.Error("poll did not use deterministic UUIDv5 operation ID")
			}
			if polls == 1 {
				writeJSON(w, 202, nil)
			} else {
				writeComputerOperation(f, w, submitted, f.fixture("exec"))
			}
			return true
		}
		return false
	})
	s := f.open(verify.Target{Platform: verify.Mac})
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	if _, err := s.Exec(ctx, []string{"true"}); err != nil {
		t.Fatal(err)
	}
	if polls != 2 || len(f.calls("POST", computerPath+"/"+s.ID()+"/operations")) != 1 {
		t.Fatal("pending operation replayed or did not poll twice")
	}
}

func TestComputerFilesProcessesAndScreenshot(t *testing.T) {
	f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
		if !strings.HasSuffix(r.URL.Path, "/operations") {
			return false
		}
		command := body["command"].(map[string]any)
		kind := command["kind"].(string)
		result := map[string]any{"kind": kind}
		switch kind {
		case "file_read":
			result["data"] = "_-8="
		case "file_write":
			result["byte_count"] = 3
		case "file_stat":
			result["file_kind"], result["size_bytes"] = "file", 3
		case "process_list":
			result["processes"] = []any{
				map[string]any{"handle": map[string]any{"computer_session_id": body["computer_session_id"], "handle_id": sessionID}, "state": "running"},
				map[string]any{"handle": map[string]any{"computer_session_id": body["computer_session_id"], "handle_id": appID}, "state": "exited", "exit_code": 7},
			}
		case "process_terminate":
			result["termination"] = "confirmed"
		default:
			t.Errorf("unexpected command kind %s", kind)
		}
		writeComputerOperation(f, w, body, operationResult(result))
		return true
	})
	s := f.open(verify.Target{Platform: verify.Mac})
	ctx := context.Background()
	data, err := s.ReadFile(ctx, "dir/a")
	if err != nil || !bytes.Equal(data, []byte{255, 239}) {
		t.Fatalf("read bytes = %v, %v", data, err)
	}
	if err := s.WriteFile(ctx, "dir/a", []byte{0, 255, 1}); err != nil {
		t.Fatal(err)
	}
	stat, err := s.Stat(ctx, "dir/a")
	if err != nil || stat.Kind != "file" || stat.Size != 3 {
		t.Fatalf("stat = %#v, %v", stat, err)
	}
	processes, err := s.Processes(ctx)
	if err != nil || len(processes) != 2 || processes[0].ID != sessionID || processes[0].ExitCode != nil || processes[1].ExitCode == nil || *processes[1].ExitCode != 7 {
		t.Fatalf("processes = %#v, %v", processes, err)
	}
	if err := s.Terminate(ctx, sessionID); err != nil {
		t.Fatal(err)
	}
	calls := f.calls("POST", computerPath+"/"+s.ID()+"/operations")
	for i, kind := range []string{"file_read", "file_write", "file_stat", "process_list", "process_terminate"} {
		command := calls[i].Body["command"].(map[string]any)
		if command["kind"] != kind || command["timeout_ms"] != float64(30000) {
			t.Fatalf("command = %#v", command)
		}
	}
	write := calls[1].Body["command"].(map[string]any)
	if write["data"] != "AP8B" || write["path_b64"] != "ZGlyL2E=" {
		t.Fatal("write did not encode bytes or preserve relative path")
	}
	handle := calls[4].Body["command"].(map[string]any)["handle"].(map[string]any)
	if !reflectMaps(handle, map[string]any{"computer_session_id": s.ID(), "handle_id": sessionID}) {
		t.Fatal("terminate handle is not session-scoped")
	}
	path := filepath.Join(t.TempDir(), "nested", "screen.png")
	shot, err := s.Screenshot(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	onDisk, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(shot, testPNG()) || !bytes.Equal(shot, onDisk) {
		t.Fatal("computer screenshot did not preserve PNG")
	}
}

func TestComputerHTTPErrorMapping(t *testing.T) {
	for _, tc := range []struct {
		status int
		detail string
		code   verify.Code
	}{
		{403, "computer_not_enabled", verify.ErrNotAvailableOnPlatform}, {401, "unauthenticated", verify.ErrAuthRejected}, {403, "forbidden", verify.ErrAuthRejected},
		{409, "run_closed", verify.ErrSessionEnded}, {404, "inaccessible", verify.ErrNotFound}, {404, "invalid_handle", verify.ErrNotFound},
		{404, "operation_not_found", verify.ErrActionUncertain}, {409, "owner_unavailable", verify.ErrActionUncertain}, {409, "request_conflict", verify.ErrSessionBusy},
		{429, "operation_limit", verify.ErrSessionBusy}, {422, "invalid_request", verify.ErrInvalidArgument}, {503, "evidence_unavailable", verify.ErrActionUncertain},
		{503, "runtime_unavailable", verify.ErrNotAvailableOnPlatform}, {503, "start_failed", verify.ErrSessionStartFailed}, {429, "computer_limit", verify.ErrComputerLimit},
	} {
		t.Run(tc.detail, func(t *testing.T) {
			f := newComputerFake(t, func(_ *fakeRevyl, w http.ResponseWriter, r *http.Request, _ map[string]any) bool {
				if !strings.HasSuffix(r.URL.Path, "/operations") {
					return false
				}
				writeJSON(w, tc.status, map[string]any{"detail": tc.detail})
				return true
			})
			s := f.open(verify.Target{Platform: verify.Mac})
			_, err := s.Exec(context.Background(), []string{"true"})
			requireCode(t, err, tc.code)
			if len(f.calls("POST", computerPath+"/"+s.ID()+"/operations")) != 1 {
				t.Fatal("failed operation was replayed")
			}
		})
	}
}

func TestComputerExecutionMapping(t *testing.T) {
	for _, tc := range []struct {
		name      string
		execution map[string]any
		code      verify.Code
	}{
		{"missing", map[string]any{"outcome": "failed", "error_code": "not_found"}, verify.ErrNotFound},
		{"denied", map[string]any{"outcome": "failed", "error_code": "access_denied"}, verify.ErrAccessDenied},
		{"timeout-confirmed", map[string]any{"outcome": "timed_out", "error_code": "timed_out", "termination": "confirmed"}, verify.ErrTimeout},
		{"timeout-unknown", map[string]any{"outcome": "timed_out", "error_code": "timed_out", "termination": "unknown"}, verify.ErrActionUncertain},
		{"timeout-queued", map[string]any{"outcome": "timed_out", "error_code": "timed_out", "termination": "confirmed", "queued": true}, verify.ErrNotStarted},
		{"timeout-not-queued", map[string]any{"outcome": "timed_out", "error_code": "timed_out", "termination": "confirmed", "queued": false}, verify.ErrTimeout},
		{"timeout-queued-invalid", map[string]any{"outcome": "timed_out", "error_code": "timed_out", "termination": "confirmed", "queued": "yes"}, verify.ErrAPI},
		{"unknown", map[string]any{"outcome": "unknown", "error_code": "lost_ack", "termination": "unknown"}, verify.ErrActionUncertain},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
				if !strings.HasSuffix(r.URL.Path, "/operations") {
					return false
				}
				writeComputerOperation(f, w, body, tc.execution)
				return true
			})
			s := f.open(verify.Target{Platform: verify.Mac})
			_, err := s.Exec(context.Background(), []string{"true"})
			requireCode(t, err, tc.code)
		})
	}
}

func TestComputerInvalidInputs(t *testing.T) {
	f := newComputerFake(t, nil)
	s := f.open(verify.Target{Platform: verify.Mac})
	ctx := context.Background()
	for _, path := range []string{"", "/etc/passwd", "../a", "a//b", "a/./b", "a\\b", "a\nb", "a:b", strings.Repeat("x", 1025)} {
		_, err := s.ReadFile(ctx, path)
		requireCode(t, err, verify.ErrInvalidArgument)
		_, err = s.Stat(ctx, path)
		requireCode(t, err, verify.ErrInvalidArgument)
		requireCode(t, s.WriteFile(ctx, path, nil), verify.ErrInvalidArgument)
	}
	for _, argv := range [][]string{nil, {}, {""}, {"a\x00"}, make([]string, 65), {strings.Repeat("x", 16385)}} {
		_, err := s.Exec(ctx, argv)
		requireCode(t, err, verify.ErrInvalidArgument)
	}
	_, err := s.Exec(ctx, []string{"a"}, verify.ExecOptions{Stdin: make([]byte, 16384)})
	requireCode(t, err, verify.ErrInvalidArgument)
	for _, timeout := range []time.Duration{-time.Second, time.Nanosecond, 300*time.Second + time.Millisecond} {
		_, err := s.Exec(ctx, []string{"true"}, verify.ExecOptions{Timeout: timeout})
		requireCode(t, err, verify.ErrInvalidArgument)
	}
	requireCode(t, s.Terminate(ctx, "123"), verify.ErrInvalidArgument)
	if len(f.calls("POST", computerPath+"/"+s.ID()+"/operations")) != 0 {
		t.Fatal("invalid input reached operations endpoint")
	}
}

func TestComputerExecReportsTruncatedOutput(t *testing.T) {
	five, zero := int64(5242880), int64(0)
	for _, tc := range []struct {
		name      string
		execution func(*fakeRevyl) map[string]any
		want      verify.ExecResult
	}{
		{"revyl-says", func(f *fakeRevyl) map[string]any { return f.fixture("truncatedExec") }, verify.ExecResult{OutputTruncated: true, StdoutByteCount: &five, StderrByteCount: &zero}},
		{"older-backend-exactly-1MiB", func(*fakeRevyl) map[string]any {
			return operationResult(map[string]any{"kind": "exec", "exit_code": 0, "stdout": base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("x"), 1048576))})
		}, verify.ExecResult{OutputTruncated: true}},
		{"not-cut", func(f *fakeRevyl) map[string]any { return f.fixture("exec") }, verify.ExecResult{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
				if !strings.HasSuffix(r.URL.Path, "/operations") {
					return false
				}
				writeComputerOperation(f, w, body, tc.execution(f))
				return true
			})
			s := f.open(verify.Target{Platform: verify.Mac})
			got, err := s.Exec(context.Background(), []string{"true"})
			if err != nil {
				t.Fatal(err)
			}
			if got.OutputTruncated != tc.want.OutputTruncated || !reflect.DeepEqual(got.StdoutByteCount, tc.want.StdoutByteCount) || !reflect.DeepEqual(got.StderrByteCount, tc.want.StderrByteCount) {
				t.Fatalf("exec result = %+v, want truncation %+v", got, tc.want)
			}
		})
	}
}

func TestComputerBinaryAndMalformedResponses(t *testing.T) {
	for _, tc := range []struct {
		name   string
		kind   string
		result map[string]any
		want   verify.Code
	}{
		{"maximum-file", "read", map[string]any{"kind": "file_read", "data": base64.URLEncoding.EncodeToString(bytes.Repeat([]byte{255}, 1048576))}, ""},
		{"oversized-file", "read", map[string]any{"kind": "file_read", "data": base64.StdEncoding.EncodeToString(make([]byte, 1048577))}, verify.ErrAPI},
		{"invalid-base64", "read", map[string]any{"kind": "file_read", "data": "%%%="}, verify.ErrAPI},
		{"noncanonical-base64", "read", map[string]any{"kind": "file_read", "data": "AB=="}, verify.ErrAPI},
		{"unbounded-output", "exec", map[string]any{"kind": "exec", "exit_code": 0, "stdout": base64.StdEncoding.EncodeToString(make([]byte, 524289)), "stderr": base64.StdEncoding.EncodeToString(make([]byte, 524288))}, verify.ErrAPI},
		{"wrong-kind", "exec", map[string]any{"kind": "file_write", "byte_count": 3}, verify.ErrAPI},
		{"wrong-byte-count", "write", map[string]any{"kind": "file_write", "byte_count": 2}, verify.ErrAPI},
		{"negative-size", "stat", map[string]any{"kind": "file_stat", "file_kind": "file", "size_bytes": -1}, verify.ErrAPI},
		{"fractional-size", "stat", map[string]any{"kind": "file_stat", "file_kind": "file", "size_bytes": 0.5}, verify.ErrAPI},
		{"truncated-flag-type", "exec", map[string]any{"kind": "exec", "exit_code": 0, "output_truncated": "yes"}, verify.ErrAPI},
		{"negative-stdout-count", "exec", map[string]any{"kind": "exec", "exit_code": 0, "stdout_byte_count": -1}, verify.ErrAPI},
		{"fractional-stderr-count", "exec", map[string]any{"kind": "exec", "exit_code": 0, "stderr_byte_count": 1.5}, verify.ErrAPI},
		{"unconfirmed-terminate", "terminate", map[string]any{"kind": "process_terminate", "termination": "unknown"}, verify.ErrAPI},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
				if !strings.HasSuffix(r.URL.Path, "/operations") {
					return false
				}
				result := tc.result
				if body["command"].(map[string]any)["kind"] == "file_stat" && tc.kind == "read" {
					result = map[string]any{"kind": "file_stat", "file_kind": "file", "size_bytes": 1048576}
				}
				writeComputerOperation(f, w, body, operationResult(result))
				return true
			})
			s := f.open(verify.Target{Platform: verify.Mac})
			var err error
			switch tc.kind {
			case "read":
				var data []byte
				data, err = s.ReadFile(context.Background(), "a")
				if tc.want == "" && !bytes.Equal(data, bytes.Repeat([]byte{255}, 1048576)) {
					t.Fatal("maximum file truncated")
				}
			case "exec":
				_, err = s.Exec(context.Background(), []string{"true"})
			case "write":
				err = s.WriteFile(context.Background(), "a", []byte("hey"))
			case "stat":
				_, err = s.Stat(context.Background(), "a")
			case "terminate":
				err = s.Terminate(context.Background(), sessionID)
			}
			if tc.want != "" {
				requireCode(t, err, tc.want)
			} else if err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestComputerPendingAndIdentityValidation(t *testing.T) {
	for _, mode := range []string{"pending-object", "wrong-session", "wrong-operation", "invalid-evidence", "invalid-json"} {
		t.Run(mode, func(t *testing.T) {
			f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
				if !strings.HasSuffix(r.URL.Path, "/operations") {
					return false
				}
				if mode == "pending-object" {
					writeJSON(w, 202, map[string]any{"status": "pending"})
					return true
				}
				if mode == "invalid-json" {
					_, _ = w.Write([]byte("not-json"))
					return true
				}
				result := f.fixture("operation")
				result["computer_session_id"] = body["computer_session_id"]
				result["operation_id"] = operationID(body["computer_session_id"].(string), body["request_id"].(string))
				switch mode {
				case "wrong-session":
					result["computer_session_id"] = sessionID
				case "wrong-operation":
					result["operation_id"] = appID
				case "invalid-evidence":
					result["evidence"] = "invented"
				}
				writeJSON(w, 200, result)
				return true
			})
			s := f.open(verify.Target{Platform: verify.Mac})
			_, err := s.Exec(context.Background(), []string{"true"})
			requireCode(t, err, verify.ErrAPI)
		})
	}
}

func TestComputerAdmissionAndStartup(t *testing.T) {
	for _, mode := range []string{"starting", "failed", "cancelled", "refused-detail", "refused-error", "runtime-unavailable", "auth", "invalid-argument"} {
		t.Run(mode, func(t *testing.T) {
			var id string
			f := newComputerFake(t, func(_ *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
				if r.URL.Path == computerPath {
					id = body["computer_session_id"].(string)
					switch mode {
					case "refused-detail":
						writeJSON(w, 403, map[string]any{"detail": "computer_not_enabled"})
					case "refused-error":
						writeJSON(w, 503, map[string]any{"error": "computer_not_enabled"})
					case "runtime-unavailable":
						writeJSON(w, 503, map[string]any{"detail": "runtime_unavailable"})
					case "auth":
						writeJSON(w, 401, map[string]any{"detail": "unauthenticated"})
					case "invalid-argument":
						writeJSON(w, 422, map[string]any{"detail": "invalid_request"})
					default:
						state := "starting"
						if mode == "failed" {
							state = "failed"
						}
						writeJSON(w, 200, map[string]any{"computer_session_id": id, "state": state, "failure_reason": "private runtime payload"})
					}
					return true
				}
				if mode == "cancelled" && r.Method == "GET" && r.URL.Path == computerPath+"/"+id {
					select {
					case <-r.Context().Done():
					case <-time.After(10 * time.Second):
					}
					writeJSON(w, 200, map[string]any{"computer_session_id": id, "state": "starting"})
					return true
				}
				return false
			})
			timeout := 5 * time.Second
			if mode == "cancelled" {
				timeout = 100 * time.Millisecond
			}
			ctx, cancel := context.WithTimeout(context.Background(), timeout)
			defer cancel()
			s, err := verify.Open(ctx, verify.Target{Platform: verify.Mac}, verify.OpenOptions{BackendURL: f.server.URL})
			if mode == "starting" {
				if err != nil {
					t.Fatal(err)
				}
				if err := s.Close(context.Background()); err != nil {
					t.Fatal(err)
				}
				if reads := f.calls("GET", computerPath+"/"+id); len(reads) != 1 || !reflect.DeepEqual(reads[0].Query, map[string][]string{"wait_seconds": {"10"}}) {
					t.Fatal("startup did not wait for the computer's detail")
				}
				return
			}
			want := verify.ErrNotAvailableOnPlatform
			switch mode {
			case "failed":
				want = verify.ErrSessionStartFailed
			case "cancelled":
				want = verify.ErrTimeout
			case "auth":
				want = verify.ErrAuthRejected
			case "invalid-argument":
				want = verify.ErrInvalidArgument
			}
			requireCode(t, err, want)
			if strings.Contains(err.Error(), "private runtime payload") {
				t.Fatal("startup leaked server payload")
			}
			stops := len(f.calls("POST", computerPath+"/"+id+"/stop"))
			wantStops := 0
			if mode == "failed" || mode == "cancelled" {
				wantStops = 1
			}
			if stops != wantStops {
				t.Fatalf("stop count %d, want %d", stops, wantStops)
			}
		})
	}
}

type computerStartRead struct {
	request string
	after   time.Duration
}

func openStartingComputer(t *testing.T, answer func(read int) (state string, latency time.Duration)) (ready time.Duration, reads []computerStartRead) {
	t.Helper()
	t.Setenv("REVYL_API_KEY", "test-token")
	var id string
	opened := time.Now()
	transport := screenshotTransport(func(r *http.Request) (*http.Response, error) {
		var body any
		switch {
		case r.Method == "POST" && r.URL.Path == computerPath:
			var request map[string]any
			if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
				return nil, err
			}
			id = request["computer_session_id"].(string)
			body = map[string]any{"computer_session_id": id, "state": "starting"}
		case r.Method == "POST" && r.URL.Path == computerPath+"/"+id+"/stop":
			body = map[string]any{"computer_session_id": id, "state": "stopped", "release": "confirmed"}
		default:
			reads = append(reads, computerStartRead{r.Method + " " + strings.ReplaceAll(r.URL.RequestURI(), id, "{id}"), time.Since(opened)})
			state, latency := answer(len(reads))
			time.Sleep(latency)
			body = map[string]any{"computer_session_id": id, "state": state}
		}
		data, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(data))}, nil
	})
	s, err := verify.Open(context.Background(), verify.Target{Platform: verify.Mac}, verify.OpenOptions{BackendURL: "https://revyl.test", HTTPClient: &http.Client{Transport: transport}})
	if err != nil {
		t.Fatal(err)
	}
	ready = time.Since(opened)
	if err := s.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	return ready, reads
}

func TestComputerStartIsReadyWhenTheWaitingReadAnswersActive(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ready, reads := openStartingComputer(t, func(int) (string, time.Duration) { return "active", 0 })
		want := []computerStartRead{{"GET " + computerPath + "/{id}?wait_seconds=10", 0}}
		if ready != 0 || !reflect.DeepEqual(reads, want) {
			t.Fatalf("ready after %s with reads %v, want no pause and only %v", ready, reads, want)
		}
	})
}

func TestComputerStartPausesTheRestOfTwoSecondsAfterAWaitingReadStillStarting(t *testing.T) {
	for _, latency := range []time.Duration{0, 1500 * time.Millisecond, 10 * time.Second} {
		t.Run(latency.String(), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				_, reads := openStartingComputer(t, func(read int) (string, time.Duration) {
					if read < 3 {
						return "starting", latency
					}
					return "active", 0
				})
				interval := max(2*time.Second, latency)
				var want []computerStartRead
				for i := range 3 {
					want = append(want, computerStartRead{"GET " + computerPath + "/{id}?wait_seconds=10", time.Duration(i) * interval})
				}
				if !reflect.DeepEqual(reads, want) {
					t.Fatalf("readiness reads = %v, want %v", reads, want)
				}
			})
		})
	}
}

func TestComputerCloseWaitsForAReleaseItsMacIsStillConfirming(t *testing.T) {
	for _, tc := range []struct {
		name          string
		settleWait    time.Duration
		confirmAtRead int64
		code          verify.Code
	}{
		{"confirms during the wait", time.Minute, 2, ""},
		{"still settling after the wait", 20 * time.Millisecond, 0, verify.ErrReleasePending},
	} {
		t.Run(tc.name, func(t *testing.T) {
			defer verify.SetComputerReleaseSettleForTest(tc.settleWait, time.Millisecond)()
			var reads, confirmed atomic.Int64
			expiry := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
			f := newComputerFake(t, func(_ *fakeRevyl, w http.ResponseWriter, r *http.Request, _ map[string]any) bool {
				id := strings.Split(strings.TrimPrefix(r.URL.Path, computerPath+"/"), "/")[0]
				release := "unknown"
				switch {
				case strings.HasSuffix(r.URL.Path, "/report"):
					if reads.Add(1) == tc.confirmAtRead || confirmed.Load() == 1 {
						release = "confirmed"
					}
				case strings.HasSuffix(r.URL.Path, "/stop"):
					if confirmed.Load() == 1 {
						release = "confirmed"
					}
				default:
					return false
				}
				writeJSON(w, 200, map[string]any{"computer_session_id": id, "state": "stopped", "release": release, "expires_at": expiry})
				return true
			})
			s := f.open(verify.Target{Platform: verify.Mac})
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			err := s.Close(ctx)
			if tc.code == "" {
				if err != nil || reads.Load() != 2 {
					t.Fatalf("close = %v after %d report reads, want nil after 2", err, reads.Load())
				}
				return
			}
			requireCode(t, err, tc.code)
			if reads.Load() == 0 {
				t.Fatal("close did not re-read the report while the release settled")
			}
			cancelled, cancelNow := context.WithCancel(context.Background())
			cancelNow()
			requireCode(t, s.Close(cancelled), verify.ErrTimeout)
			if stops := len(f.calls("POST", computerPath+"/"+s.ID()+"/stop")); stops != 1 {
				t.Fatalf("a cancelled close sent stop again (%d stops)", stops)
			}
			confirmed.Store(1)
			if err := s.Close(ctx); err != nil {
				t.Fatalf("retried close = %v, want nil", err)
			}
			if err := s.Close(ctx); err != nil {
				t.Fatalf("close after confirmation = %v, want nil", err)
			}
			if stops := len(f.calls("POST", computerPath+"/"+s.ID()+"/stop")); stops != 2 {
				t.Fatalf("stop count %d, want 2", stops)
			}
		})
	}
	t.Run("past the lifetime", func(t *testing.T) {
		f := newComputerFake(t, func(_ *fakeRevyl, w http.ResponseWriter, r *http.Request, _ map[string]any) bool {
			if !strings.HasSuffix(r.URL.Path, "/stop") {
				return false
			}
			id := strings.Split(strings.TrimPrefix(r.URL.Path, computerPath+"/"), "/")[0]
			writeJSON(w, 200, map[string]any{"computer_session_id": id, "state": "stopped", "release": "unknown", "expires_at": "2000-01-01T00:00:00Z"})
			return true
		})
		s, err := verify.Open(context.Background(), verify.Target{Platform: verify.Mac}, verify.OpenOptions{BackendURL: f.server.URL})
		if err != nil {
			t.Fatal(err)
		}
		requireCode(t, s.Close(context.Background()), verify.ErrActionUncertain)
		if reads := len(f.calls("GET", computerPath+"/"+s.ID()+"/report")); reads != 0 {
			t.Fatalf("report reads %d, want 0", reads)
		}
	})
}

func TestComputerCloseReleaseAndInflightCancellation(t *testing.T) {
	for _, tc := range []struct {
		state, release string
		code           verify.Code
	}{{"stopped", "unknown", verify.ErrActionUncertain}, {"starting", "pending", verify.ErrActionUncertain}, {"active", "confirmed", verify.ErrAPI}, {"owner_lost", "confirmed", ""}} {
		t.Run(tc.state+"-"+tc.release, func(t *testing.T) {
			f := newComputerFake(t, func(_ *fakeRevyl, w http.ResponseWriter, r *http.Request, _ map[string]any) bool {
				if !strings.HasSuffix(r.URL.Path, "/stop") {
					return false
				}
				id := strings.Split(strings.TrimPrefix(r.URL.Path, computerPath+"/"), "/")[0]
				writeJSON(w, 200, map[string]any{"computer_session_id": id, "state": tc.state, "release": tc.release})
				return true
			})
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			s, err := verify.Open(ctx, verify.Target{Platform: verify.Mac}, verify.OpenOptions{BackendURL: f.server.URL})
			if err != nil {
				t.Fatal(err)
			}
			first := s.Close(ctx)
			repeated, cancelRepeated := context.WithCancel(context.Background())
			cancelRepeated()
			second := s.Close(repeated)
			if tc.code != "" {
				requireCode(t, first, tc.code)
				requireCode(t, second, tc.code)
			} else if first != nil || second != nil {
				t.Fatalf("close = %v, %v", first, second)
			}
			if len(f.calls("POST", computerPath+"/"+s.ID()+"/stop")) != 1 {
				t.Fatal("failed close was replayed")
			}
		})
	}
	for release, code := range map[string]verify.Code{"confirmed": verify.ErrSessionEnded, "pending": verify.ErrActionUncertain} {
		t.Run("inflight-"+release, func(t *testing.T) {
			started := make(chan struct{})
			aborted := make(chan struct{})
			f := newComputerFake(t, func(_ *fakeRevyl, w http.ResponseWriter, r *http.Request, _ map[string]any) bool {
				if strings.HasSuffix(r.URL.Path, "/stop") {
					id := strings.Split(strings.TrimPrefix(r.URL.Path, computerPath+"/"), "/")[0]
					writeJSON(w, 200, map[string]any{"computer_session_id": id, "state": "stopped", "release": release})
					return true
				}
				if !strings.HasSuffix(r.URL.Path, "/operations") {
					return false
				}
				close(started)
				<-r.Context().Done()
				close(aborted)
				return true
			})
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			s, err := verify.Open(ctx, verify.Target{Platform: verify.Mac}, verify.OpenOptions{BackendURL: f.server.URL})
			if err != nil {
				t.Fatal(err)
			}
			done := make(chan error, 1)
			go func() { _, err := s.Exec(ctx, []string{"sleep", "10"}); done <- err }()
			select {
			case <-started:
			case <-ctx.Done():
				t.Fatal("operation did not start")
			}
			closeErr := s.Close(ctx)
			if (closeErr == nil) != (code == verify.ErrSessionEnded) {
				t.Fatalf("close = %v", closeErr)
			}
			select {
			case err := <-done:
				requireCode(t, err, code)
				if strings.Contains(err.Error(), "closed by Close") != (code == verify.ErrSessionEnded) {
					t.Fatalf("message = %v", err)
				}
			case <-ctx.Done():
				t.Fatal("close did not cancel inflight operation")
			}
			select {
			case <-aborted:
			case <-ctx.Done():
				t.Fatal("inflight HTTP request remained open")
			}
		})
	}
}

func TestComputerTransportFailureAndContextUncertainty(t *testing.T) {
	for _, mode := range []string{"transport", "context"} {
		t.Run(mode, func(t *testing.T) {
			f := newComputerFake(t, func(_ *fakeRevyl, w http.ResponseWriter, r *http.Request, _ map[string]any) bool {
				if !strings.HasSuffix(r.URL.Path, "/operations") {
					return false
				}
				if mode == "context" {
					<-r.Context().Done()
					return true
				}
				conn, _, err := w.(http.Hijacker).Hijack()
				if err != nil {
					t.Error(err)
					return true
				}
				_ = conn.Close()
				return true
			})
			s := f.open(verify.Target{Platform: verify.Mac})
			ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
			defer cancel()
			_, err := s.Exec(ctx, []string{"true"})
			requireCode(t, err, verify.ErrActionUncertain)
			if strings.Contains(err.Error(), "may still be running") != (mode == "context") {
				t.Fatalf("message = %v", err)
			}
			if len(f.calls("POST", computerPath+"/"+s.ID()+"/operations")) != 1 {
				t.Fatal("uncertain mutation replayed")
			}
		})
	}
}

func TestMobileComputerMethodsUnavailable(t *testing.T) {
	f := newFake(t)
	s := f.open(verify.Target{Platform: verify.Android, AppID: appID})
	ctx := context.Background()
	_, err := s.Exec(ctx, []string{"true"})
	requireCode(t, err, verify.ErrNotAvailableOnPlatform)
	_, err = s.ReadFile(ctx, "a")
	requireCode(t, err, verify.ErrNotAvailableOnPlatform)
	requireCode(t, s.WriteFile(ctx, "a", nil), verify.ErrNotAvailableOnPlatform)
	_, err = s.Stat(ctx, "a")
	requireCode(t, err, verify.ErrNotAvailableOnPlatform)
	_, err = s.Processes(ctx)
	requireCode(t, err, verify.ErrNotAvailableOnPlatform)
	requireCode(t, s.Terminate(ctx, sessionID), verify.ErrNotAvailableOnPlatform)
}

func TestComputerEvidenceLogs(t *testing.T) {
	for _, evidence := range []string{"pending", "failed"} {
		t.Run(evidence, func(t *testing.T) {
			f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
				if !strings.HasSuffix(r.URL.Path, "/operations") {
					return false
				}
				result := f.fixture("operation")
				result["computer_session_id"] = body["computer_session_id"]
				result["operation_id"] = operationID(body["computer_session_id"].(string), body["request_id"].(string))
				result["evidence"] = evidence
				writeJSON(w, 200, result)
				return true
			})
			var mu sync.Mutex
			var lines []string
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			s, err := verify.Open(ctx, verify.Target{Platform: verify.Mac}, verify.OpenOptions{BackendURL: f.server.URL, Log: func(line string) { mu.Lock(); defer mu.Unlock(); lines = append(lines, line) }})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := s.Exec(ctx, []string{"true"}); err != nil {
				t.Fatal(err)
			}
			if err := s.Close(ctx); err != nil {
				t.Fatal(err)
			}
			mu.Lock()
			defer mu.Unlock()
			logs := strings.Join(lines, "\n")
			if !strings.Contains(logs, "report evidence "+evidence) || strings.Contains(logs, "current paid Revyl plan") {
				t.Fatalf("missing evidence log or availability notice on a successful start: %s", logs)
			}
		})
	}
}

func TestComputerProcessResponseValidation(t *testing.T) {
	for _, mode := range []string{"cross-session", "duplicate", "invalid-id", "invalid-state", "running-with-exit", "invalid-exit", "missing-list", "oversized-list"} {
		t.Run(mode, func(t *testing.T) {
			f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
				if !strings.HasSuffix(r.URL.Path, "/operations") {
					return false
				}
				handle := map[string]any{"computer_session_id": body["computer_session_id"], "handle_id": sessionID}
				process := map[string]any{"handle": handle, "state": "running"}
				processes := []any{process}
				switch mode {
				case "cross-session":
					handle["computer_session_id"] = appID
				case "duplicate":
					processes = append(processes, process)
				case "invalid-id":
					handle["handle_id"] = "123"
				case "invalid-state":
					process["state"] = "unknown"
				case "running-with-exit":
					process["exit_code"] = 0
				case "invalid-exit":
					process["state"] = "exited"
					process["exit_code"] = 256
				case "oversized-list":
					processes = make([]any, 65)
				}
				result := map[string]any{"kind": "process_list", "processes": processes}
				if mode == "missing-list" {
					delete(result, "processes")
				}
				writeComputerOperation(f, w, body, operationResult(result))
				return true
			})
			s := f.open(verify.Target{Platform: verify.Mac})
			_, err := s.Processes(context.Background())
			requireCode(t, err, verify.ErrAPI)
		})
	}
}

func TestComputerScreenshotValidation(t *testing.T) {
	for _, mode := range []string{"null", "mismatched-dimensions", "oversized-dimensions", "invalid-base64", "invalid-png"} {
		t.Run(mode, func(t *testing.T) {
			f := newComputerFake(t, func(_ *fakeRevyl, w http.ResponseWriter, r *http.Request, _ map[string]any) bool {
				if !strings.HasSuffix(r.URL.Path, "/screen/screenshot") {
					return false
				}
				if mode == "null" {
					writeJSON(w, 200, nil)
					return true
				}
				result := map[string]any{"width": 1280, "height": 800, "png": base64.StdEncoding.EncodeToString(testPNG())}
				switch mode {
				case "mismatched-dimensions":
					result["width"] = 1200
				case "oversized-dimensions":
					result["width"] = 4096
				case "invalid-base64":
					result["png"] = "bad"
				case "invalid-png":
					result["png"] = "bm90LXBuZw=="
				}
				writeJSON(w, 200, result)
				return true
			})
			s := f.open(verify.Target{Platform: verify.Mac})
			_, err := s.Screenshot(context.Background())
			requireCode(t, err, verify.ErrAPI)
		})
	}
}

func TestComputerTargetsRejectDeviceFields(t *testing.T) {
	for name, target := range map[string]verify.Target{
		"app": {AppID: appID}, "bundle": {BundleID: "com.example.app"}, "url": {URL: "https://example.test"}, "build": {BuildID: buildID}, "artifact": {ArtifactURL: "https://example.test/app.zip"},
		"branch": {Branch: "main"}, "model": {DeviceModel: "test-model"}, "os": {OSVersion: "test-os"}, "idle": {IdleTimeoutSeconds: 600}, "viewport": {Viewport: &verify.Viewport{Width: 1280, Height: 800}}, "sign-in": {SignIn: &verify.SignIn{Path: "/", Secret: "test"}},
	} {
		t.Run(name, func(t *testing.T) {
			f := newComputerFake(t, nil)
			target.Platform = verify.Mac
			_, err := verify.Open(context.Background(), target, verify.OpenOptions{BackendURL: f.server.URL})
			requireCode(t, err, verify.ErrInvalidArgument)
			if len(f.calls("POST", computerPath)) != 0 {
				t.Fatal("invalid computer target reached server")
			}
		})
	}
}

func TestComputerLifetimeAbove24HoursIsLeftToRevyl(t *testing.T) {
	f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
		if r.Method != "POST" || !strings.HasSuffix(r.URL.Path, "/extend") {
			return false
		}
		report := f.fixture("activeWithExpiry")
		report["computer_session_id"] = strings.Split(strings.TrimPrefix(r.URL.Path, computerPath+"/"), "/")[0]
		writeJSON(w, 200, report)
		return true
	})
	s := f.open(verify.Target{Platform: verify.Mac, Timeout: 96 * time.Hour})
	if err := s.Extend(context.Background(), 96*time.Hour); err != nil {
		t.Fatal(err)
	}
	create := f.calls("POST", computerPath)
	extend := f.calls("POST", computerPath+"/"+s.ID()+"/extend")
	if len(create) != 1 || create[0].Body["timeout_seconds"] != float64(345600) || len(extend) != 1 || extend[0].Body["timeout_seconds"] != float64(345600) {
		t.Fatalf("96-hour lifetime not sent: create %v, extend %v", create, extend)
	}
}

func TestPersistentLifetimeUnderNineMinutesIsRefusedBeforeCallingRevyl(t *testing.T) {
	f := newComputerFake(t, func(*fakeRevyl, http.ResponseWriter, *http.Request, map[string]any) bool { return false })
	_, err := verify.OpenPersistent(context.Background(), "notes-mac", verify.OpenPersistentOptions{PersistentOptions: verify.PersistentOptions{BackendURL: f.server.URL}, Timeout: 539 * time.Second})
	requireCode(t, err, verify.ErrInvalidArgument)
	if !strings.Contains(err.Error(), "at least 9m0s") {
		t.Fatalf("wrong refusal: %v", err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.requests) != 0 {
		t.Fatalf("refused lifetime reached Revyl: %v", f.requests)
	}
}

func TestPersistentStartTooShortForRevylNamesItsMinimum(t *testing.T) {
	const id = "22222222-3333-4444-8555-666666666666"
	f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
		switch {
		case r.Method == "GET" && r.URL.Path == computerPath+"/persistent":
			writeJSON(w, 200, map[string]any{"computers": []any{map[string]any{"computer_id": id, "state": "stopped", "durable": true, "created_at": "2026-01-01T00:00:00Z"}}, "total": 1})
		case r.Method == "POST" && r.URL.Path == computerPath+"/"+id+"/start":
			writeJSON(w, 422, map[string]any{"detail": "invalid_request", "min_timeout_seconds": 600})
		default:
			return false
		}
		return true
	})
	_, err := verify.OpenPersistent(context.Background(), id, verify.OpenPersistentOptions{PersistentOptions: verify.PersistentOptions{BackendURL: f.server.URL}, Timeout: 9 * time.Minute})
	requireCode(t, err, verify.ErrInvalidArgument)
	if !strings.Contains(err.Error(), "Timeout of at least 10m0s") {
		t.Fatalf("wrong refusal: %v", err)
	}
}

func TestPersistentStartAboveMaximumIsRefusedWithoutStop(t *testing.T) {
	const id = "22222222-3333-4444-8555-666666666666"
	f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
		switch {
		case r.Method == "GET" && r.URL.Path == computerPath+"/persistent":
			writeJSON(w, 200, map[string]any{"computers": []any{map[string]any{"computer_id": id, "state": "stopped", "durable": true, "created_at": "2026-01-01T00:00:00Z"}}, "total": 1})
		case r.Method == "POST" && r.URL.Path == computerPath+"/"+id+"/start":
			writeJSON(w, 409, map[string]any{"detail": "lifetime_unsupported", "max_timeout_seconds": 86400})
		default:
			return false
		}
		return true
	})
	_, err := verify.OpenPersistent(context.Background(), id, verify.OpenPersistentOptions{PersistentOptions: verify.PersistentOptions{BackendURL: f.server.URL}, Timeout: 96 * time.Hour})
	requireCode(t, err, verify.ErrNotAvailableOnPlatform)
	var typed *verify.Error
	if !errors.As(err, &typed) || typed.Reason != verify.ReasonLifetimeUnsupported || !strings.Contains(err.Error(), "Timeout of at most 24h0m0s") {
		t.Fatalf("wrong refusal: %v", err)
	}
	if len(f.calls("POST", computerPath+"/"+id+"/start")) != 1 || len(f.calls("POST", computerPath+"/"+id+"/stop")) != 0 {
		t.Fatal("refused start was not definitive")
	}
}

func TestPersistentStartFollowsARunReplacingItsFailedStartOnlyWhileTheComputerIsStarting(t *testing.T) {
	const id = "22222222-3333-4444-8555-666666666666"
	computer := func(state string) map[string]any {
		return map[string]any{"computer_id": id, "state": state, "durable": true, "created_at": "2026-01-01T00:00:00Z"}
	}
	for _, state := range []string{"starting", "stopped"} {
		t.Run(state, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				t.Setenv("REVYL_API_KEY", "test-token")
				reports := []string{"failed", "active"}
				transport := screenshotTransport(func(r *http.Request) (*http.Response, error) {
					var body any
					switch r.URL.Path {
					case computerPath + "/persistent":
						body = map[string]any{"computers": []any{computer("stopped")}, "total": 1}
					case computerPath + "/" + id:
						body = map[string]any{"persistent": computer(state)}
					case computerPath + "/" + id + "/start":
						body = computer("starting")
					case computerPath + "/" + id + "/report":
						body = map[string]any{"computer_session_id": id, "state": reports[0], "release": "confirmed"}
						if len(reports) > 1 {
							reports = reports[1:]
						}
					case computerPath + "/" + id + "/stop":
						body = map[string]any{"computer_session_id": id, "state": "stopped", "release": "confirmed"}
					default:
						t.Fatalf("unexpected computer request: %s %s", r.Method, r.URL.Path)
					}
					data, err := json.Marshal(body)
					if err != nil {
						return nil, err
					}
					return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(data))}, nil
				})
				s, err := verify.OpenPersistent(context.Background(), id, verify.OpenPersistentOptions{PersistentOptions: verify.PersistentOptions{BackendURL: "https://revyl.test", HTTPClient: &http.Client{Transport: transport}}})
				if state == "starting" {
					if err != nil || s.ID() != id {
						t.Fatalf("open of a computer still starting on a replacement run = %v", err)
					}
					defer s.Close(context.Background())
				} else {
					requireCode(t, err, verify.ErrSessionStartFailed)
				}
				if len(reports) != 1 {
					t.Fatalf("reports left unread: %v", reports)
				}
			})
		})
	}
}

func TestComputerPollingRetriesWithoutResubmission(t *testing.T) {
	var submitted map[string]any
	polls := 0
	f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
		if strings.HasSuffix(r.URL.Path, "/operations") {
			submitted = body
			writeJSON(w, 202, nil)
			return true
		}
		if strings.Contains(r.URL.Path, "/operations/") {
			polls++
			if polls < 3 {
				writeJSON(w, 503, map[string]any{"detail": "evidence_unavailable"})
			} else {
				writeComputerOperation(f, w, submitted, f.fixture("exec"))
			}
			return true
		}
		return false
	})
	s := f.open(verify.Target{Platform: verify.Mac})
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	if _, err := s.Exec(ctx, []string{"true"}); err != nil {
		t.Fatal(err)
	}
	if polls != 3 || len(f.calls("POST", computerPath+"/"+s.ID()+"/operations")) != 1 {
		t.Fatal("poll retry resubmitted mutation or did not retry twice")
	}
}

func TestComputerExecInvalidUTF8(t *testing.T) {
	for _, tc := range []struct {
		bytes []byte
		want  string
	}{
		{[]byte{255, 255}, "��"}, {[]byte{226, 130}, "�"}, {[]byte{226, 130, 65}, "�A"},
		{[]byte{240, 159, 146}, "�"}, {[]byte{237, 160, 128}, "���"}, {[]byte{192, 128}, "��"},
		{[]byte{225, 128, 65}, "�A"}, {[]byte{240, 144, 128}, "�"}, {[]byte{224, 128, 128}, "���"}, {[]byte{244, 144, 128, 128}, "����"},
	} {
		t.Run(fmt.Sprintf("%x", tc.bytes), func(t *testing.T) {
			f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
				if !strings.HasSuffix(r.URL.Path, "/operations") {
					return false
				}
				writeComputerOperation(f, w, body, operationResult(map[string]any{"kind": "exec", "exit_code": 0, "stdout": base64.StdEncoding.EncodeToString(tc.bytes), "stderr": ""}))
				return true
			})
			s := f.open(verify.Target{Platform: verify.Mac})
			result, err := s.Exec(context.Background(), []string{"true"})
			if err != nil {
				t.Fatal(err)
			}
			if result.Stdout != tc.want {
				t.Fatalf("UTF-8 decoding = %q, want %q like TypeScript", result.Stdout, tc.want)
			}
		})
	}
}

func TestComputerScreenshotExceedsOrdinaryResponseLimit(t *testing.T) {
	image := make([]byte, 13*1024*1024)
	copy(image, testPNG())
	f := newComputerFake(t, func(_ *fakeRevyl, w http.ResponseWriter, r *http.Request, _ map[string]any) bool {
		if !strings.HasSuffix(r.URL.Path, "/screen/screenshot") {
			return false
		}
		writeJSON(w, 200, map[string]any{"width": 1280, "height": 800, "png": base64.StdEncoding.EncodeToString(image)})
		return true
	})
	s := f.open(verify.Target{Platform: verify.Mac})
	result, err := s.Screenshot(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(result, image) {
		t.Fatal("computer screenshot truncated at ordinary response size limit")
	}
}

func TestLinuxComputerOperations(t *testing.T) {
	f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
		if !strings.HasSuffix(r.URL.Path, "/operations") {
			return false
		}
		command := body["command"].(map[string]any)
		var result map[string]any
		switch command["kind"] {
		case "exec":
			return false
		case "file_write":
			result = map[string]any{"kind": "file_write", "byte_count": 3}
		case "file_read":
			result = map[string]any{"kind": "file_read", "data": "AP8B"}
		case "file_stat":
			result = map[string]any{"kind": "file_stat", "file_kind": "file", "size_bytes": 3}
		case "process_list":
			result = map[string]any{"kind": "process_list", "processes": []any{map[string]any{"handle": map[string]any{"computer_session_id": body["computer_session_id"], "handle_id": sessionID}, "state": "running"}}}
		case "process_terminate":
			result = map[string]any{"kind": "process_terminate", "termination": "confirmed"}
		}
		writeComputerOperation(f, w, body, operationResult(result))
		return true
	})
	s := f.open(verify.Target{Platform: verify.Linux})
	start := f.calls("POST", computerPath)
	if len(start) != 1 || !reflectMaps(start[0].Body, map[string]any{"computer_session_id": s.ID(), "os": "linux"}) {
		t.Fatal("Linux did not request os:linux")
	}
	if s.ViewerURL() != "https://viewer.test/sessions/"+s.ID()+"?kind=computer" {
		t.Fatal("Linux viewer did not use computer link")
	}
	ctx := context.Background()
	result, err := s.Exec(ctx, []string{"printf", "%s", "hello"})
	if err != nil || result.Stdout != "ok\n" {
		t.Fatalf("Linux exec = %#v, %v", result, err)
	}
	if err := s.WriteFile(ctx, "hello.bin", []byte{0, 255, 1}); err != nil {
		t.Fatal(err)
	}
	data, err := s.ReadFile(ctx, "hello.bin")
	if err != nil || !bytes.Equal(data, []byte{0, 255, 1}) {
		t.Fatalf("Linux read = %v, %v", data, err)
	}
	stat, err := s.Stat(ctx, "hello.bin")
	if err != nil || stat.Kind != "file" || stat.Size != 3 {
		t.Fatalf("Linux stat = %#v, %v", stat, err)
	}
	processes, err := s.Processes(ctx)
	if err != nil || len(processes) != 1 || processes[0].ID != sessionID {
		t.Fatalf("Linux processes = %#v, %v", processes, err)
	}
	if err := s.Terminate(ctx, sessionID); err != nil {
		t.Fatal(err)
	}
	shot, err := s.Screenshot(ctx)
	if err != nil || !bytes.Equal(shot, testPNG()) {
		t.Fatalf("Linux screenshot error = %v", err)
	}
	_, err = s.Instruction(ctx, "Open settings")
	requireCode(t, err, verify.ErrNotAvailableOnPlatform)
	_, err = s.Validation(ctx, "Settings are visible")
	requireCode(t, err, verify.ErrNotAvailableOnPlatform)
	if err := s.Close(ctx); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(ctx); err != nil {
		t.Fatal(err)
	}
	if len(f.calls("POST", computerPath+"/"+s.ID()+"/stop")) != 1 {
		t.Fatal("Linux stop replayed")
	}
}

func TestComputerAdmissionForBothPlatforms(t *testing.T) {
	for _, platform := range []verify.Platform{verify.Mac, verify.Linux} {
		for _, tc := range []struct {
			name   string
			status int
			body   map[string]any
			code   verify.Code
		}{
			{"disabled", 403, map[string]any{"detail": "computer_not_enabled"}, verify.ErrNotAvailableOnPlatform},
			{"runtime", 503, map[string]any{"detail": "runtime_unavailable"}, verify.ErrNotAvailableOnPlatform},
			{"capacity", 429, map[string]any{"detail": "computer_limit"}, verify.ErrComputerLimit},
		} {
			t.Run(string(platform)+"/"+tc.name, func(t *testing.T) {
				f := newComputerFake(t, func(_ *fakeRevyl, w http.ResponseWriter, r *http.Request, _ map[string]any) bool {
					if r.URL.Path != computerPath {
						return false
					}
					writeJSON(w, tc.status, tc.body)
					return true
				})
				_, err := verify.Open(context.Background(), verify.Target{Platform: platform}, verify.OpenOptions{BackendURL: f.server.URL})
				requireCode(t, err, tc.code)
				if len(f.calls("POST", computerPath)) != 1 {
					t.Fatal("admission refusal retried create")
				}
				f.mu.Lock()
				count := len(f.requests)
				f.mu.Unlock()
				if count != 1 {
					t.Fatal("definite admission refusal attempted cleanup or another request")
				}
				message := strings.ToLower(err.Error())
				if tc.code == verify.ErrComputerLimit && (!strings.Contains(message, "queued") || !strings.Contains(message, "concurrency")) {
					t.Fatal("computer limit message does not describe both possible causes")
				}
				if platform == verify.Linux && strings.Contains(message, "no mac") {
					t.Fatal("Linux availability error uses Mac-only wording")
				}
			})
		}
	}
}

func TestComputerNoHostStopsStartupPolling(t *testing.T) {
	for _, platform := range []verify.Platform{verify.Mac, verify.Linux} {
		t.Run(string(platform), func(t *testing.T) {
			var id string
			f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
				if r.URL.Path == computerPath {
					id = body["computer_session_id"].(string)
					writeJSON(w, 200, map[string]any{"computer_session_id": id, "state": "starting"})
					return true
				}
				if r.URL.Path == computerPath+"/"+id {
					result := f.fixture("noHost")
					result["computer_session_id"] = id
					writeJSON(w, 200, result)
					return true
				}
				return false
			})
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_, err := verify.Open(ctx, verify.Target{Platform: platform}, verify.OpenOptions{BackendURL: f.server.URL})
			requireCode(t, err, verify.ErrSessionStartFailed)
			if len(f.calls("GET", computerPath+"/"+id)) != 1 {
				t.Fatal("no_host continued polling")
			}
			if len(f.calls("POST", computerPath+"/"+id+"/stop")) != 1 {
				t.Fatal("no_host did not attempt exactly one cleanup")
			}
			message := strings.ToLower(err.Error())
			if !strings.Contains(message, "120") || !strings.Contains(message, "host") {
				t.Fatal("no_host does not explain 120-second unclaimed-start deadline")
			}
		})
	}
}

func TestComputerRecordings(t *testing.T) {
	for _, platform := range []verify.Platform{verify.Mac, verify.Linux} {
		for _, mode := range []string{"available", "null-metadata", "unavailable", "active", "terminal-unreleased", "active-released", "wrong-report-id", "malformed-duration", "malformed-time", "malformed-url", "other-404"} {
			t.Run(string(platform)+"/"+mode, func(t *testing.T) {
				var id string
				f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
					if r.URL.Path == computerPath {
						id = body["computer_session_id"].(string)
						return false
					}
					if strings.HasSuffix(r.URL.Path, "/report") {
						report := f.fixture("stopped")
						report["computer_session_id"] = id
						switch mode {
						case "active":
							report["state"] = "active"
							report["release"] = "pending"
						case "terminal-unreleased":
							report["release"] = "unknown"
						case "active-released":
							report["state"] = "active"
						case "wrong-report-id":
							report["computer_session_id"] = appID
						}
						writeJSON(w, 200, report)
						return true
					}
					if strings.HasSuffix(r.URL.Path, "/recording") {
						if mode == "unavailable" {
							writeJSON(w, 404, f.fixture("recordingUnavailable"))
							return true
						}
						if mode == "other-404" {
							writeJSON(w, 404, map[string]any{"error": "inaccessible"})
							return true
						}
						recording := f.fixture("recording")
						switch mode {
						case "null-metadata":
							recording["duration_seconds"] = nil
							recording["started_at"] = nil
						case "malformed-duration":
							recording["duration_seconds"] = -1
						case "malformed-time":
							recording["started_at"] = "not-a-time"
						case "malformed-url":
							recording["url"] = "not-a-url"
						}
						writeJSON(w, 200, recording)
						return true
					}
					return false
				})
				var mu sync.Mutex
				var lines []string
				ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
				defer cancel()
				s, err := verify.Open(ctx, verify.Target{Platform: platform}, verify.OpenOptions{BackendURL: f.server.URL, Log: func(line string) { mu.Lock(); defer mu.Unlock(); lines = append(lines, line) }})
				if err != nil {
					t.Fatal(err)
				}
				if err := s.Close(ctx); err != nil {
					t.Fatal(err)
				}
				recordingCtx, cancelRecording := context.WithTimeout(ctx, 2*time.Second)
				defer cancelRecording()
				recording, err := s.Recording(recordingCtx)
				switch mode {
				case "active", "terminal-unreleased", "active-released":
					requireCode(t, err, verify.ErrSessionBusy)
					if len(f.calls("GET", computerPath+"/"+id+"/recording")) != 0 {
						t.Fatal("recording fetched before terminal confirmed release")
					}
				case "wrong-report-id", "malformed-duration", "malformed-time", "malformed-url":
					requireCode(t, err, verify.ErrAPI)
				case "other-404":
					if err == nil {
						t.Fatal("unrelated recording 404 silently treated as unavailable")
					}
				case "unavailable":
					if err != nil || recording != nil {
						t.Fatal("recording_unavailable should return nil,nil")
					}
				case "null-metadata":
					if err != nil || recording == nil || recording.Duration != nil || recording.StartedAt != nil {
						t.Fatal("nullable recording metadata was not preserved")
					}
				default:
					if err != nil {
						t.Fatal(err)
					}
					fixture := f.fixture("recording")
					started, _ := time.Parse(time.RFC3339, fixture["started_at"].(string))
					if recording == nil || recording.URL != fixture["url"] || recording.Duration == nil || *recording.Duration != 12500*time.Millisecond || recording.StartedAt == nil || !recording.StartedAt.Equal(started) {
						t.Fatal("incorrect recording metadata")
					}
				}
				mu.Lock()
				defer mu.Unlock()
				logs := strings.Join(lines, "\n")
				if strings.Contains(logs, "signature=") || strings.Contains(logs, "media.example.test") {
					t.Fatal("signed recording URL leaked to log callback")
				}
				if len(f.calls("GET", computerPath+"/"+id+"/report")) != 1 {
					t.Fatal("recording did not check latest report")
				}
			})
		}
	}
}

func TestDeviceRecordingUnavailable(t *testing.T) {
	f := newFake(t)
	s := f.open(verify.Target{Platform: verify.Android, AppID: appID})
	_, err := s.Recording(context.Background())
	requireCode(t, err, verify.ErrNotAvailableOnPlatform)
}

func TestComputerExpiry(t *testing.T) {
	for _, platform := range []verify.Platform{verify.Mac, verify.Linux} {
		for _, mode := range []string{"future", "expired", "invalid", "missing"} {
			t.Run(string(platform)+"/"+mode, func(t *testing.T) {
				var id string
				f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
					if r.URL.Path == computerPath {
						id = body["computer_session_id"].(string)
						report := f.fixture("activeWithExpiry")
						report["computer_session_id"] = id
						if mode == "expired" {
							report["expires_at"] = "2020-01-01T00:00:00Z"
						}
						if mode == "invalid" {
							report["expires_at"] = "not-a-time"
						}
						if mode == "missing" {
							delete(report, "expires_at")
						}
						writeJSON(w, 200, report)
						return true
					}
					if strings.HasSuffix(r.URL.Path, "/report") {
						report := f.fixture("stopped")
						report["computer_session_id"] = id
						writeJSON(w, 200, report)
						return true
					}
					if strings.HasSuffix(r.URL.Path, "/recording") {
						writeJSON(w, 404, f.fixture("recordingUnavailable"))
						return true
					}
					return false
				})
				ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
				defer cancel()
				s, err := verify.Open(ctx, verify.Target{Platform: platform}, verify.OpenOptions{BackendURL: f.server.URL})
				if mode == "invalid" {
					requireCode(t, err, verify.ErrAPI)
					return
				}
				if err != nil {
					t.Fatal(err)
				}
				if s.ExpiresAt().IsZero() && mode != "missing" {
					t.Fatal("computer expiry was not exposed")
				}
				if mode == "missing" && !s.ExpiresAt().IsZero() {
					t.Fatal("missing server expiry should remain zero")
				}
				if mode == "expired" {
					_, err := s.Exec(ctx, []string{"true"})
					requireCode(t, err, verify.ErrSessionEnded)
					_, err = s.Screenshot(ctx)
					requireCode(t, err, verify.ErrSessionEnded)
					if len(f.calls("POST", computerPath+"/"+id+"/operations")) != 0 {
						t.Fatal("expired computer submitted an operation")
					}
				} else if _, err := s.Exec(ctx, []string{"true"}); err != nil {
					t.Fatal(err)
				}
				if err := s.Close(ctx); err != nil {
					t.Fatal(err)
				}
				recordingCtx, cancelRecording := context.WithTimeout(ctx, 2*time.Second)
				defer cancelRecording()
				if recording, err := s.Recording(recordingCtx); recording != nil || err != nil {
					t.Fatal("close or recording was blocked by expired session lifetime")
				}
			})
		}
	}
	f := newFake(t)
	s := f.open(verify.Target{Platform: verify.Android, AppID: appID})
	if !s.ExpiresAt().IsZero() {
		t.Fatal("device exposed an invented expiry")
	}
}

func TestComputerExpiryCancelsInflightObservation(t *testing.T) {
	var expiry time.Time
	started := make(chan struct{})
	f := newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
		if r.URL.Path == computerPath {
			expiry = time.Now().Add(250 * time.Millisecond)
			report := f.fixture("active")
			report["computer_session_id"] = body["computer_session_id"]
			report["expires_at"] = expiry.Format(time.RFC3339Nano)
			writeJSON(w, 200, report)
			return true
		}
		if strings.HasSuffix(r.URL.Path, "/operations") {
			close(started)
			<-r.Context().Done()
			return true
		}
		return false
	})
	s := f.open(verify.Target{Platform: verify.Linux})
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_, err := s.Exec(ctx, []string{"sleep", "10"})
	requireCode(t, err, verify.ErrActionUncertain)
	if ctx.Err() != nil {
		t.Fatal("operation waited for caller deadline instead of computer expiry")
	}
	select {
	case <-started:
	default:
		t.Fatal("operation never reached server")
	}
	if !s.ExpiresAt().Equal(expiry) {
		t.Fatal("server expiry changed")
	}
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("expiry cancellation lost deadline cause")
	}
}

func TestComputerAdmittedStartupFailureCleansUp(t *testing.T) {
	for _, tc := range []struct {
		status int
		detail string
		code   verify.Code
	}{
		{403, "computer_not_enabled", verify.ErrNotAvailableOnPlatform},
		{422, "invalid_request", verify.ErrInvalidArgument},
		{429, "computer_limit", verify.ErrComputerLimit},
		{503, "runtime_unavailable", verify.ErrNotAvailableOnPlatform},
	} {
		t.Run(tc.detail, func(t *testing.T) {
			var id string
			f := newComputerFake(t, func(_ *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
				if r.URL.Path == computerPath {
					id = body["computer_session_id"].(string)
					writeJSON(w, 200, map[string]any{"computer_session_id": id, "state": "starting"})
					return true
				}
				if r.Method == "GET" && r.URL.Path == computerPath+"/"+id {
					writeJSON(w, tc.status, map[string]any{"detail": tc.detail})
					return true
				}
				return false
			})
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			defer cancel()
			_, err := verify.Open(ctx, verify.Target{Platform: verify.Linux}, verify.OpenOptions{BackendURL: f.server.URL})
			requireCode(t, err, tc.code)
			if len(f.calls("POST", computerPath)) != 1 || len(f.calls("POST", computerPath+"/"+id+"/stop")) != 1 {
				t.Fatal("admitted startup failure skipped cleanup or replayed create")
			}
		})
	}
}

const transferID = "33333333-4444-4555-8666-777777777777"

type storageFake struct {
	server        *httptest.Server
	mu            sync.Mutex
	stored        []byte
	authorization []string
	download      []byte
}

func newStorageFake(t *testing.T, download []byte) *storageFake {
	t.Helper()
	storage := &storageFake{download: download}
	storage.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		storage.mu.Lock()
		storage.authorization = append(storage.authorization, r.Header.Get("Authorization"))
		if r.Method == "PUT" {
			storage.stored = data
		}
		storage.mu.Unlock()
		if r.Method == "GET" {
			_, _ = w.Write(storage.download)
		}
	}))
	t.Cleanup(storage.server.Close)
	return storage
}

func newTransferFake(t *testing.T, storage *storageFake, settled map[string]any, missing bool) *fakeRevyl {
	t.Helper()
	t.Cleanup(verify.SetComputerTransferPollForTest(time.Millisecond))
	with := func(fields map[string]any) map[string]any {
		maps.Copy(fields, settled)
		return fields
	}
	return newComputerFake(t, func(f *fakeRevyl, w http.ResponseWriter, r *http.Request, body map[string]any) bool {
		path := r.URL.Path
		switch {
		case missing && r.Method == "POST" && (strings.HasSuffix(path, "/files/uploads") || strings.HasSuffix(path, "/files/downloads")):
			writeJSON(w, 404, map[string]any{"detail": "Not Found"})
		case settled["error_code"] == "unobserved" && ((r.Method == "GET" && strings.HasSuffix(path, "/files/uploads/"+transferID)) || (r.Method == "POST" && strings.HasSuffix(path, "/files/downloads"))):
			writeJSON(w, 503, map[string]any{"detail": "evidence_unavailable"})
		case strings.HasSuffix(path, "/operations"):
			kind := body["command"].(map[string]any)["kind"].(string)
			result := map[string]any{"kind": kind}
			switch kind {
			case "file_read":
				result["data"] = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{9}, 1048576))
			case "file_stat":
				result["file_kind"], result["size_bytes"] = "file", 1048586
			case "file_write":
				result["byte_count"] = 65536
			}
			writeComputerOperation(f, w, body, operationResult(result))
		case r.Method == "POST" && strings.HasSuffix(path, "/files/uploads"):
			writeJSON(w, 200, map[string]any{"transfer_id": transferID, "size_bytes": body["size_bytes"], "upload_url": storage.server.URL + "/upload?X-Amz-Signature=fixture-only", "expires_at": "2099-01-01T00:00:00Z"})
		case strings.HasSuffix(path, "/files/uploads/"+transferID+"/commit"):
			writeJSON(w, 200, map[string]any{"transfer_id": transferID, "direction": "upload", "state": "pending"})
		case r.Method == "GET" && strings.HasSuffix(path, "/files/uploads/"+transferID):
			writeJSON(w, 200, with(map[string]any{"transfer_id": transferID, "direction": "upload"}))
		case r.Method == "POST" && strings.HasSuffix(path, "/files/downloads"):
			writeJSON(w, 200, with(map[string]any{"transfer_id": transferID, "direction": "download", "download_url": storage.server.URL + "/download?X-Amz-Signature=fixture-only"}))
		case r.Method == "DELETE" && strings.HasSuffix(path, "/files/downloads/"+transferID):
			w.WriteHeader(204)
		default:
			return false
		}
		return true
	})
}

func TestComputerWriteFileOver64KiBGoesThroughStorageAnd64KiBOrLessAsBefore(t *testing.T) {
	storage := newStorageFake(t, nil)
	f := newTransferFake(t, storage, map[string]any{"state": "succeeded", "size_bytes": 65537}, false)
	s := f.open(verify.Target{Platform: verify.Mac})
	ctx := context.Background()
	data := append(bytes.Repeat([]byte{7}, 65536), '!')
	if err := s.WriteFile(ctx, "dir/big.bin", data); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(storage.stored, data) || len(storage.authorization) != 1 || storage.authorization[0] != "" {
		t.Fatal("upload did not put the exact bytes to storage without Revyl credentials")
	}
	base := computerPath + "/" + s.ID()
	if create := f.calls("POST", base+"/files/uploads"); len(create) != 1 || create[0].Body["size_bytes"] != float64(65537) {
		t.Fatalf("upload create = %#v", create)
	}
	if commit := f.calls("POST", base+"/files/uploads/"+transferID+"/commit"); len(commit) != 1 || !reflectMaps(commit[0].Body, map[string]any{"path_b64": "ZGlyL2JpZy5iaW4=", "append": false}) {
		t.Fatalf("upload commit = %#v", commit)
	}
	if len(f.calls("POST", base+"/operations")) != 0 {
		t.Fatal("a large write submitted a file_write operation")
	}
	if err := s.WriteFile(ctx, "dir/small.bin", make([]byte, 65536)); err != nil {
		t.Fatal(err)
	}
	if calls := f.calls("POST", base+"/operations"); len(calls) != 1 || calls[0].Body["command"].(map[string]any)["kind"] != "file_write" || len(f.calls("POST", base+"/files/uploads")) != 1 {
		t.Fatal("a 64 KiB write did not use file_write")
	}
}

func TestComputerReadFileOver1MiBGoesThroughStorageChecksSizeAndDeletesTheCopy(t *testing.T) {
	for _, tc := range []struct {
		name      string
		delivered int
		code      verify.Code
	}{{"whole", 1048586, ""}, {"short", 1048580, verify.ErrAPI}} {
		t.Run(tc.name, func(t *testing.T) {
			storage := newStorageFake(t, bytes.Repeat([]byte{9}, tc.delivered))
			f := newTransferFake(t, storage, map[string]any{"state": "succeeded", "size_bytes": 1048586}, false)
			s := f.open(verify.Target{Platform: verify.Mac})
			data, err := s.ReadFile(context.Background(), "big.bin")
			if tc.code == "" && (err != nil || !bytes.Equal(data, storage.download)) {
				t.Fatalf("read %d bytes, %v", len(data), err)
			}
			if tc.code != "" {
				requireCode(t, err, tc.code)
				if strings.Contains(err.Error(), "fixture-only") {
					t.Fatal("error carries the presigned URL")
				}
			}
			base := computerPath + "/" + s.ID()
			if create := f.calls("POST", base+"/files/downloads"); len(create) != 1 || create[0].Body["path_b64"] != "YmlnLmJpbg==" {
				t.Fatalf("download create = %#v", create)
			}
			if len(storage.authorization) != 1 || storage.authorization[0] != "" {
				t.Fatal("download sent Revyl credentials to storage")
			}
			if len(f.calls("DELETE", base+"/files/downloads/"+transferID)) != 1 {
				t.Fatal("staged download was not deleted")
			}
		})
	}
}

func TestComputerLargeTransferFailuresAndOldBackendsMapToTypedErrors(t *testing.T) {
	for _, tc := range []struct {
		call, failure string
		code          verify.Code
		reason        verify.RefusalReason
	}{
		{"write", "access_denied", verify.ErrAccessDenied, ""},
		{"write", "transfer_failed", verify.ErrAPI, ""},
		{"read", "not_found", verify.ErrNotFound, ""},
		{"write", "Not Found", verify.ErrNotAvailableOnPlatform, verify.ReasonFileTransferUnsupported},
		{"read", "Not Found", verify.ErrNotAvailableOnPlatform, verify.ReasonFileTransferUnsupported},
		{"write", "unobserved", verify.ErrActionUncertain, ""},
		{"read", "unobserved", verify.ErrAPI, ""},
	} {
		t.Run(tc.call+"/"+tc.failure, func(t *testing.T) {
			storage := newStorageFake(t, nil)
			f := newTransferFake(t, storage, map[string]any{"state": "failed", "error_code": tc.failure}, tc.failure == "Not Found")
			s := f.open(verify.Target{Platform: verify.Mac})
			var err error
			if tc.call == "write" {
				err = s.WriteFile(context.Background(), "big.bin", make([]byte, 65537))
			} else {
				_, err = s.ReadFile(context.Background(), "big.bin")
			}
			requireCode(t, err, tc.code)
			for _, other := range []verify.Code{verify.ErrActionUncertain, verify.ErrAPI} {
				if other != tc.code && errors.Is(err, other) {
					t.Fatalf("error also matches %s", other)
				}
			}
			var typed *verify.Error
			if errors.As(err, &typed); typed.Reason != tc.reason {
				t.Fatalf("reason = %q", typed.Reason)
			}
			wantPuts := 0
			if tc.call == "write" && tc.failure != "Not Found" {
				wantPuts = 1
			}
			if len(storage.authorization) != wantPuts {
				t.Fatalf("storage requests = %d", len(storage.authorization))
			}
		})
	}
}
