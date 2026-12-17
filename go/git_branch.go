package verify

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const sessionGitTimeout = 5 * time.Second

var gitRemoteCredentialsPattern = regexp.MustCompile(`^([A-Za-z][A-Za-z0-9+.-]*://)[^/?#]*@`)

// sessionBranch is the branch the target names or Verify detects, not necessarily the branch whose build runs.
type sessionBranch struct {
	name     string
	detected bool
}

type sessionGit struct {
	branch                  *sessionBranch
	repositoryDefaultBranch string
	buildGitMetadata        map[string]string
}

func findRevylConfigFile(cwd string) string {
	for current := cwd; ; current = filepath.Dir(current) {
		candidate := filepath.Join(current, ".revyl", "config.yaml")
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
		if filepath.Dir(current) == current {
			return ""
		}
	}
}

// checkoutDirectory finds the project root of the nearest .revyl/config.yaml, or cwd if there is none.
func checkoutDirectory(cwd string) string {
	if absolute, err := filepath.Abs(cwd); err == nil {
		cwd = absolute
	}
	if configPath := findRevylConfigFile(cwd); configPath != "" {
		return filepath.Dir(filepath.Dir(configPath))
	}
	return cwd
}

func readSessionGit(ctx context.Context, directory, namedBranch string, needIdentity bool) sessionGit {
	var git sessionGit
	if namedBranch != "" {
		git.branch = &sessionBranch{name: namedBranch}
		if !needIdentity {
			return git
		}
	}
	ctx, cancel := context.WithTimeout(ctx, sessionGitTimeout)
	defer cancel()
	checkout := readCheckout(ctx, directory, needIdentity)
	if checkout == nil && ctx.Err() != nil {
		return git
	}
	ci := detectCIBranch(checkout)
	if git.branch == nil {
		name := ci.name
		if !ci.found && checkout != nil && checkout.branch != "" && !syntheticGitHubBranch(checkout.branch) {
			name = branchCandidate(checkout.branch)
		}
		if name != "" {
			git.branch = &sessionBranch{name: name, detected: true}
		}
	}
	if !needIdentity {
		return git
	}
	if checkout != nil && checkout.head != "" {
		git.buildGitMetadata = map[string]string{"commit": checkout.head}
		if checkout.remote != "" {
			git.buildGitMetadata["remote"] = checkout.remote
		}
	}
	if isBuildBranchName(ci.repositoryDefaultBranch) {
		git.repositoryDefaultBranch = ci.repositoryDefaultBranch
	} else if checkout != nil {
		head, ok := runDetectionGit(ctx, directory, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD")
		name, origin := strings.CutPrefix(strings.TrimRight(head, "\r\n"), "refs/remotes/origin/")
		if ok && origin && isBuildBranchName(name) {
			git.repositoryDefaultBranch = name
		}
	}
	return git
}

type gitCheckout struct {
	branch, head, repository, remote string
	parents                          []string
}

// branchCandidate bounds a detected name as the CLI does; Revyl validates it.
func branchCandidate(name string) string {
	if !utf8.ValidString(name) {
		return strings.Repeat("invalid-utf8", 24)
	}
	if utf8.RuneCountInString(name) <= 4096 {
		return name
	}
	return string([]rune(name)[:4096])
}

func readCheckout(ctx context.Context, dir string, needIdentity bool) *gitCheckout {
	inside, ok := runDetectionGit(ctx, dir, "rev-parse", "--is-inside-work-tree")
	if !ok || strings.TrimSpace(inside) != "true" {
		return nil
	}
	checkout := &gitCheckout{}
	if branchRef, ok := runDetectionGit(ctx, dir, "symbolic-ref", "--quiet", "HEAD"); ok && strings.HasPrefix(branchRef, "refs/heads/") {
		checkout.branch = strings.TrimRight(strings.TrimPrefix(branchRef, "refs/heads/"), "\r\n")
	}
	if !needIdentity && checkout.branch != "" && os.Getenv("GITHUB_ACTIONS") != "true" && os.Getenv("BUILDKITE") != "true" {
		return checkout
	}
	head, ok := runDetectionGit(ctx, dir, "rev-parse", "--verify", "HEAD")
	commit := strings.TrimSpace(head)
	if ok && isFullCommitSHA(commit) {
		checkout.head = strings.ToLower(commit)
	}
	if origin, ok := runDetectionGit(ctx, dir, "remote", "get-url", "origin"); ok {
		checkout.repository = normalizeRepository(origin)
		remote := gitRemoteCredentialsPattern.ReplaceAllString(strings.TrimSpace(origin), "$1")
		if end := strings.IndexAny(remote, "?#"); end >= 0 {
			remote = remote[:end]
		}
		checkout.remote = remote
	}
	if checkout.head != "" && os.Getenv("GITHUB_ACTIONS") == "true" && strings.HasPrefix(os.Getenv("GITHUB_REF"), "refs/pull/") {
		commit, _ := runDetectionGit(ctx, dir, "cat-file", "-p", checkout.head)
		for _, line := range strings.Split(commit, "\n") {
			if line == "" {
				break
			}
			if parent, isParent := strings.CutPrefix(line, "parent "); isParent {
				checkout.parents = append(checkout.parents, parent)
			}
		}
	}
	return checkout
}

func syntheticGitHubBranch(branch string) bool {
	if os.Getenv("GITHUB_ACTIONS") != "true" || !strings.HasPrefix(os.Getenv("GITHUB_REF"), "refs/pull/") {
		return false
	}
	return branch == os.Getenv("GITHUB_REF_NAME") || branch == os.Getenv("GITHUB_REF")
}

type ciBranches struct {
	name                    string
	found                   bool
	repositoryDefaultBranch string
}

func detectCIBranch(checkout *gitCheckout) ciBranches {
	if os.Getenv("GITHUB_ACTIONS") == "true" {
		return detectGitHubBranch(checkout)
	}
	if os.Getenv("GITLAB_CI") == "true" {
		return detectGitLabBranch(checkout)
	}
	if os.Getenv("BUILDKITE") == "true" {
		return detectBuildkiteBranch(checkout)
	}
	return ciBranches{}
}

type githubBranchEvent struct {
	Number     int    `json:"number"`
	Ref        string `json:"ref"`
	After      string `json:"after"`
	Repository struct {
		FullName      string `json:"full_name"`
		DefaultBranch any    `json:"default_branch"`
	} `json:"repository"`
	PullRequest struct {
		Number int `json:"number"`
		Head   struct {
			SHA  string `json:"sha"`
			Ref  string `json:"ref"`
			Repo struct {
				FullName string `json:"full_name"`
			} `json:"repo"`
		} `json:"head"`
		Base struct {
			Repo struct {
				FullName string `json:"full_name"`
			} `json:"repo"`
		} `json:"base"`
	} `json:"pull_request"`
}

func detectGitHubBranch(checkout *gitCheckout) ciBranches {
	event := readBranchEvent(os.Getenv("GITHUB_EVENT_PATH"))
	defaultBranch, _ := event.Repository.DefaultBranch.(string)
	ci := ciBranches{repositoryDefaultBranch: defaultBranch}
	repository := normalizeRepository(os.Getenv("GITHUB_REPOSITORY"))
	if repository == "" {
		if checkout == nil {
			return ci
		}
		return ciBranches{}
	}
	pr := event.PullRequest
	if pr.Head.Ref != "" && pr.Head.SHA != "" {
		baseRepository := normalizeRepository(pr.Base.Repo.FullName)
		headRepository := normalizeRepository(pr.Head.Repo.FullName)
		if baseRepository != repository || headRepository == "" {
			if checkout == nil {
				return ci
			}
			return ciBranches{}
		}
		if checkout != nil {
			if checkout.repository != baseRepository && checkout.repository != headRepository {
				return ciBranches{}
			}
			mergeCheckout := strings.HasPrefix(os.Getenv("GITHUB_REF"), "refs/pull/") && strings.HasSuffix(os.Getenv("GITHUB_REF"), "/merge") &&
				sameCommit(checkout.head, os.Getenv("GITHUB_SHA")) && slices.ContainsFunc(checkout.parents, func(parent string) bool { return sameCommit(parent, pr.Head.SHA) })
			if !sameCommit(checkout.head, pr.Head.SHA) && !mergeCheckout {
				return ciBranches{}
			}
			if checkout.branch != "" && checkout.branch != pr.Head.Ref && !syntheticGitHubBranch(checkout.branch) {
				return ci
			}
		}
		ci.name, ci.found = pullRequestHeadBranch(pr.Head.Ref, pr.Head.Repo.FullName, headRepository != baseRepository)
		return ci
	}
	if checkout != nil && (checkout.repository != repository || !sameCommit(checkout.head, os.Getenv("GITHUB_SHA"))) {
		return ciBranches{}
	}
	ref := os.Getenv("GITHUB_REF")
	if checkout != nil && strings.HasPrefix(ref, "refs/pull/") {
		return ciBranches{}
	}
	if checkout != nil && checkout.branch != "" || os.Getenv("GITHUB_HEAD_REF") != "" || os.Getenv("GITHUB_REF_TYPE") == "tag" || !strings.HasPrefix(ref, "refs/heads/") {
		return ci
	}
	ci.name = branchCandidate(strings.TrimPrefix(ref, "refs/heads/"))
	ci.found = ci.name != ""
	return ci
}

func detectGitLabBranch(checkout *gitCheckout) ciBranches {
	if checkout != nil && !sameCommit(checkout.head, os.Getenv("CI_COMMIT_SHA")) {
		return ciBranches{}
	}
	ci := ciBranches{repositoryDefaultBranch: os.Getenv("CI_DEFAULT_BRANCH")}
	if checkout == nil {
		return ci
	}
	projectURL := func(projectPath string) string {
		if projectPath == "" {
			return ""
		}
		serverURL := os.Getenv("CI_SERVER_URL")
		if serverURL == "" {
			serverURL = "https://gitlab.com"
		}
		return strings.TrimSuffix(serverURL, "/") + "/" + projectPath
	}
	mergeRequest := os.Getenv("CI_MERGE_REQUEST_IID") != ""
	var sourceRepository, targetRepository string
	if mergeRequest {
		sourceRepository = projectURL(os.Getenv("CI_MERGE_REQUEST_SOURCE_PROJECT_PATH"))
		targetRepository = projectURL(os.Getenv("CI_MERGE_REQUEST_PROJECT_PATH"))
	}
	project := os.Getenv("CI_PROJECT_URL")
	if project == "" {
		project = projectURL(os.Getenv("CI_PROJECT_PATH"))
	}
	if project != "" || sourceRepository != "" || targetRepository != "" {
		if checkout.repository == "" || !slices.ContainsFunc([]string{project, sourceRepository, targetRepository}, func(remote string) bool {
			return normalizeRepository(remote) == checkout.repository
		}) {
			return ciBranches{}
		}
	}
	if checkout.branch != "" || os.Getenv("CI_COMMIT_TAG") != "" {
		return ci
	}
	if mergeRequest {
		fork := sourceRepository != "" && targetRepository != "" && sourceRepository != targetRepository
		ci.name, ci.found = pullRequestHeadBranch(os.Getenv("CI_MERGE_REQUEST_SOURCE_BRANCH_NAME"), sourceRepository, fork)
		return ci
	}
	ci.name = branchCandidate(os.Getenv("CI_COMMIT_BRANCH"))
	ci.found = ci.name != ""
	return ci
}

type buildkiteSource struct {
	reviewNumber   int
	repositoryURL  string
	repository     string
	fork           bool
	commit, branch string
}

func readBuildkiteSource() (buildkiteSource, bool) {
	source := buildkiteSource{repositoryURL: os.Getenv("BUILDKITE_REPO")}
	pipelineRepository := normalizeRepository(source.repositoryURL)
	if pipelineRepository == "" {
		return buildkiteSource{}, false
	}
	source.repository = pipelineRepository
	if review, err := strconv.Atoi(os.Getenv("BUILDKITE_PULL_REQUEST")); err == nil && review > 0 {
		source.reviewNumber = review
		if headRepositoryURL := os.Getenv("BUILDKITE_PULL_REQUEST_REPO"); headRepositoryURL != "" {
			source.repositoryURL, source.repository = headRepositoryURL, normalizeRepository(headRepositoryURL)
			if source.repository == "" {
				return buildkiteSource{}, false
			}
		}
	}
	source.fork = source.repository != pipelineRepository
	source.commit = os.Getenv("BUILDKITE_PULL_REQUEST_HEAD_COMMIT")
	if source.commit == "" {
		source.commit = os.Getenv("BUILDKITE_COMMIT")
	}
	source.branch = os.Getenv("BUILDKITE_BRANCH")
	if source.fork {
		if _, branch, prefixed := strings.Cut(source.branch, ":"); prefixed {
			source.branch = branch
		}
	}
	return source, true
}

func detectBuildkiteBranch(checkout *gitCheckout) ciBranches {
	ci := ciBranches{repositoryDefaultBranch: os.Getenv("BUILDKITE_PIPELINE_DEFAULT_BRANCH")}
	source, ok := readBuildkiteSource()
	if !ok {
		if checkout == nil {
			return ci
		}
		return ciBranches{}
	}
	if checkout != nil {
		if checkout.repository != source.repository || !sameCommit(checkout.head, source.commit) {
			return ciBranches{}
		}
		if checkout.branch != "" && checkout.branch != source.branch {
			return ci
		}
	}
	if os.Getenv("BUILDKITE_TAG") != "" {
		return ci
	}
	if source.reviewNumber > 0 {
		ci.name, ci.found = pullRequestHeadBranch(source.branch, source.repositoryURL, source.fork)
		return ci
	}
	if checkout != nil && checkout.branch != "" {
		return ci
	}
	ci.name = branchCandidate(source.branch)
	ci.found = ci.name != ""
	return ci
}

// pullRequestHeadBranch names the pull request's own branch, owner:branch for a fork. A verified pull request without a usable
// name still counts as found.
func pullRequestHeadBranch(branch, headRepository string, fork bool) (string, bool) {
	if branch == "" {
		return "", true
	}
	if !fork {
		return branchCandidate(branch), true
	}
	owner := repositoryNamespace(headRepository)
	if owner == "" {
		return "", true
	}
	return branchCandidate(owner + ":" + branch), true
}

func readBranchEvent(path string) githubBranchEvent {
	var event githubBranchEvent
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 1024*1024 {
		return event
	}
	file, err := os.Open(path)
	if err != nil {
		return event
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, 1024*1024+1))
	if err != nil || len(data) > 1024*1024 || json.Unmarshal(data, &event) != nil {
		return githubBranchEvent{}
	}
	return event
}

// parseRepository splits a repository reference, such as owner/name, an HTTPS URL or an SSH remote, into its lowercase host and
// case-preserving path.
func parseRepository(value string) (host, repositoryPath string) {
	value = strings.TrimSpace(value)
	if value == "" {
		return "", ""
	}
	if strings.HasPrefix(value, "git@") && strings.Contains(value, ":") {
		value = "ssh://" + strings.Replace(value, ":", "/", 1)
	}
	if !strings.Contains(value, "://") {
		if strings.Count(value, "/") != 1 || strings.HasPrefix(value, ".") {
			return "", ""
		}
		value = "https://github.com/" + value
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.Hostname() == "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", ""
	}
	repositoryPath = strings.TrimSuffix(strings.TrimSuffix(parsed.Path, "/"), ".git")
	if repositoryPath == "" {
		return "", ""
	}
	return strings.ToLower(parsed.Host), repositoryPath
}

func normalizeRepository(value string) string {
	host, repositoryPath := parseRepository(value)
	if repositoryPath == "" {
		return ""
	}
	if host == "github.com" {
		repositoryPath = strings.ToLower(repositoryPath)
	}
	return host + repositoryPath
}

func repositoryNamespace(value string) string {
	_, repositoryPath := parseRepository(value)
	segments := strings.Split(strings.TrimPrefix(repositoryPath, "/"), "/")
	if len(segments) < 2 || slices.Contains(segments, "") {
		return ""
	}
	return strings.Join(segments[:len(segments)-1], "/")
}

func isFullCommitSHA(commit string) bool {
	if len(commit) != 40 && len(commit) != 64 {
		return false
	}
	_, err := hex.DecodeString(commit)
	return err == nil
}

func sameCommit(a, b string) bool {
	return isFullCommitSHA(a) && strings.EqualFold(a, b)
}

type boundedGitOutput struct {
	bytes.Buffer
}

func (b *boundedGitOutput) Write(p []byte) (int, error) {
	n := len(p)
	_, _ = b.Buffer.Write(p[:min(len(p), 64*1024-b.Len())])
	return n, nil
}

// runDetectionGit runs git in dir with prompts, credential helpers and optional locks turned off, as the Revyl CLI does.
func runDetectionGit(ctx context.Context, dir string, args ...string) (string, bool) {
	command := exec.CommandContext(ctx, "git", append([]string{"-C", filepath.Clean(dir)}, args...)...)
	for _, value := range os.Environ() {
		key, _, _ := strings.Cut(value, "=")
		switch key {
		case "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_TERMINAL_PROMPT", "GCM_INTERACTIVE", "GIT_ASKPASS", "SSH_ASKPASS", "GIT_OPTIONAL_LOCKS", "GIT_SSH", "GIT_SSH_COMMAND":
			continue
		}
		command.Env = append(command.Env, value)
	}
	command.Env = append(command.Env, "GIT_TERMINAL_PROMPT=0", "GCM_INTERACTIVE=never", "GIT_ASKPASS=", "SSH_ASKPASS=", "GIT_OPTIONAL_LOCKS=0", "GIT_SSH_COMMAND=ssh -oBatchMode=yes -oConnectTimeout=3 -oConnectionAttempts=1")
	command.WaitDelay = 200 * time.Millisecond
	var output boundedGitOutput
	command.Stdout = &output
	err := command.Run()
	return output.String(), err == nil
}
