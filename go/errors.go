package verify

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
)

type Code string

type RefusalReason string

const (
	ReasonWebRuntimeUnavailable         RefusalReason = "web_runtime_unavailable"
	ReasonWebRuntimeNotConfigured       RefusalReason = "web_runtime_not_configured"
	ReasonComputerLimit                 RefusalReason = "computer_limit"
	ReasonRuntimeUnavailable            RefusalReason = "runtime_unavailable"
	ReasonComputerRuntimeUnavailable    RefusalReason = "computer_runtime_unavailable"
	ReasonComputerAtCapacity            RefusalReason = "computer_at_capacity"
	ReasonComputerPlatformAtCapacity    RefusalReason = "computer_platform_at_capacity"
	ReasonComputerNotRunning            RefusalReason = "computer_not_running"
	ReasonComputerCannotHostPlatform    RefusalReason = "computer_cannot_host_platform"
	ReasonComputerNotFound              RefusalReason = "computer_not_found"
	ReasonWebBuildRequired              RefusalReason = "web_build_required"
	ReasonWebBuildNotSupported          RefusalReason = "web_build_not_supported"
	ReasonIOSBuildRequired              RefusalReason = "ios_build_required"
	ReasonIOSBuildNotSupported          RefusalReason = "ios_build_not_supported"
	ReasonAndroidBuildRequired          RefusalReason = "android_build_required"
	ReasonAndroidBuildNotSupported      RefusalReason = "android_build_not_supported"
	ReasonWebSessionConflict            RefusalReason = "web_session_conflict"
	ReasonIOSSessionConflict            RefusalReason = "ios_session_conflict"
	ReasonAndroidSessionConflict        RefusalReason = "android_session_conflict"
	ReasonNotAvailableOnPlatform        RefusalReason = "not_available_on_platform"
	ReasonPersistentComputersNotEnabled RefusalReason = "persistent_computers_not_enabled"
	ReasonRequestTimeout                RefusalReason = "request_timeout"
	ReasonProtocolError                 RefusalReason = "protocol_error"

	ReasonSessionProfileUndefined         RefusalReason = "session_profile_undefined"
	ReasonSessionProfileSourceRequired    RefusalReason = "session_profile_source_required"
	ReasonSessionProfileFilesNeedNamed    RefusalReason = "session_profile_files_need_named"
	ReasonSessionProfileScriptUnavailable RefusalReason = "session_profile_script_unavailable"
	ReasonRepositoryConnectionMissing     RefusalReason = "repository_connection_missing"
	ReasonProjectNotFound                 RefusalReason = "project_not_found"
	ReasonRepositoryUnavailable           RefusalReason = "repository_unavailable"
	ReasonLifetimeUnsupported             RefusalReason = "lifetime_unsupported"
	ReasonUpgradeRequired                 RefusalReason = "upgrade_required"
	ReasonNoFocusedInput                  RefusalReason = "no_focused_input"
	ReasonFocusedInputUnavailable         RefusalReason = "focused_input_unavailable"

	ReasonComputerLocalInferenceUnavailable RefusalReason = "computer_local_inference_unavailable"
	ReasonInferenceNotEnabled               RefusalReason = "inference_not_enabled"
	ReasonInferenceUnavailable              RefusalReason = "inference_unavailable"
	ReasonStepEngineUnavailable             RefusalReason = "step_engine_unavailable"
	ReasonFileTransferUnsupported           RefusalReason = "file_transfer_unsupported"

	ReasonOrganizationRequired         RefusalReason = "organization_required"
	ReasonOrganizationNotMember        RefusalReason = "organization_not_member"
	ReasonOrganizationMismatch         RefusalReason = "organization_mismatch"
	ReasonOrganizationHeaderMalformed  RefusalReason = "organization_header_malformed"
	ReasonOrganizationHeaderNotAllowed RefusalReason = "organization_header_not_allowed"
	ReasonAPIKeyOrganizationMismatch   RefusalReason = "api_key_organization_mismatch"
	ReasonAPIKeyOrganizationNotMember  RefusalReason = "api_key_organization_not_member"
)

func (c Code) Error() string { return string(c) }

const (
	ErrInvalidArgument        Code = "INVALID_ARGUMENT"
	ErrConfigNotFound         Code = "CONFIG_NOT_FOUND"
	ErrConfigInvalid          Code = "CONFIG_INVALID"
	ErrAuthMissing            Code = "AUTH_MISSING"
	ErrComputerIDMissing      Code = "COMPUTER_ID_MISSING"
	ErrAuthRejected           Code = "AUTH_REJECTED"
	ErrEdgeBlocked            Code = "EDGE_BLOCKED"
	ErrAPI                    Code = "API_ERROR"
	ErrSessionStartFailed     Code = "SESSION_START_FAILED"
	ErrSessionEnded           Code = "SESSION_ENDED"
	ErrSessionBusy            Code = "SESSION_BUSY"
	ErrComputerLimit          Code = "COMPUTER_LIMIT"
	ErrNotAvailableOnPlatform Code = "NOT_AVAILABLE_ON_PLATFORM"
	ErrActionFailed           Code = "ACTION_FAILED"
	ErrActionUncertain        Code = "ACTION_UNCERTAIN"
	ErrReleasePending         Code = "RELEASE_PENDING"
	ErrNotStarted             Code = "NOT_STARTED"
	ErrInstructionFailed      Code = "INSTRUCTION_FAILED"
	ErrValidationFailed       Code = "VALIDATION_FAILED"
	ErrStepFailed             Code = "STEP_FAILED"
	ErrCommandFailed          Code = "COMMAND_FAILED"
	ErrNotFound               Code = "NOT_FOUND"
	ErrAccessDenied           Code = "ACCESS_DENIED"
	ErrModelError             Code = "MODEL_ERROR"
	ErrModelKeyMissing        Code = "MODEL_KEY_MISSING"
	ErrSessionProfileFailed   Code = "SESSION_PROFILE_FAILED"
	ErrTimeout                Code = "TIMEOUT"
)

type Error struct {
	Code       Code
	Reason     RefusalReason
	HTTPStatus int
	Message    string
	Cause      error
	ExecResult *ExecResult
	// Outcome is set on ErrSessionProfileFailed: how the profile's run ended, such as "script_failed".
	Outcome string
	// FailureReason is set on ErrSessionProfileFailed: Revyl's reason, which never holds a secret or the script's output.
	FailureReason string

	legacyProfileRefusal bool
}

func (e *Error) Error() string { return fmt.Sprintf("%s: %s", e.Code, e.Message) }
func (e *Error) Unwrap() error { return e.Cause }
func (e *Error) Is(target error) bool {
	switch t := target.(type) {
	case Code:
		return e.Code == t
	case *Error:
		return t != nil && e.Code == t.Code
	default:
		return false
	}
}

func failure(code Code, message string) error { return &Error{Code: code, Message: message} }

const changeOrganization = "Set REVYL_ORG_ID to the ID of an organization this API key works in, or unset it. With a saved Revyl login, run `revyl org switch` instead."

var organizationRefusals = map[RefusalReason]string{
	ReasonOrganizationRequired:         "In Verify, set REVYL_ORG_ID to that organization's ID, use an API key created for one organization, or, with a saved Revyl login, run `revyl org switch`; REVYL_API_KEY doesn't follow the switch.",
	ReasonOrganizationNotMember:        changeOrganization,
	ReasonOrganizationMismatch:         changeOrganization,
	ReasonOrganizationHeaderMalformed:  changeOrganization,
	ReasonOrganizationHeaderNotAllowed: changeOrganization,
	ReasonAPIKeyOrganizationMismatch:   changeOrganization,
	ReasonAPIKeyOrganizationNotMember:  "Use an API key whose owner is a member of the organization.",
}

// organizationNotApproved reports a saved login approved for another organization than its sign-in asked for, with none chosen since.
func organizationNotApproved(requested, approved string) error {
	return &Error{Code: ErrAuthRejected, Reason: ReasonOrganizationRequired, Message: fmt.Sprintf("The last Revyl sign-in asked for the organization %q, but the login you approved is for %s, so Verify sent nothing. Choose an organization. %s", requested, approved, organizationRefusals[ReasonOrganizationRequired])}
}

// organizationRefusal is Revyl's refusal of the organization a request is for, which it answers before doing anything, or nil.
func organizationRefusal(r response) error {
	if r.status != 400 && r.status != 403 && r.status != 409 {
		return nil
	}
	var body struct {
		Detail struct {
			Code    RefusalReason `json:"code"`
			Message string        `json:"message"`
		} `json:"detail"`
	}
	if json.Unmarshal(r.body, &body) != nil {
		return nil
	}
	fix, ok := organizationRefusals[body.Detail.Code]
	if !ok {
		return nil
	}
	message := strings.TrimSpace(body.Detail.Message)
	if message != "" {
		message += " "
	}
	return &Error{Code: ErrAuthRejected, Reason: body.Detail.Code, HTTPStatus: r.status, Message: fmt.Sprintf("Revyl refused this request's organization (HTTP %d, %s). %s%s", r.status, body.Detail.Code, message, fix)}
}

func isOrganizationRefusal(err error) bool {
	var typed *Error
	return errors.As(err, &typed) && organizationRefusals[typed.Reason] != ""
}

func refusalReason(r response) RefusalReason {
	var raw struct {
		Detail json.RawMessage `json:"detail"`
		Error  json.RawMessage `json:"error"`
	}
	if json.Unmarshal(r.body, &raw) != nil {
		return ""
	}
	var detail string
	if json.Unmarshal(raw.Detail, &detail) != nil {
		var nested struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(raw.Detail, &nested) == nil {
			detail = nested.Error
		}
	}
	var topLevel string
	_ = json.Unmarshal(raw.Error, &topLevel)
	for _, reason := range []RefusalReason{RefusalReason(detail), RefusalReason(topLevel)} {
		switch reason {
		case ReasonWebRuntimeUnavailable, ReasonWebRuntimeNotConfigured, ReasonComputerLimit, ReasonRuntimeUnavailable, ReasonComputerRuntimeUnavailable,
			ReasonComputerAtCapacity, ReasonComputerPlatformAtCapacity, ReasonComputerNotRunning, ReasonComputerCannotHostPlatform, ReasonComputerNotFound,
			ReasonWebBuildRequired, ReasonWebBuildNotSupported, ReasonIOSBuildRequired, ReasonIOSBuildNotSupported,
			ReasonAndroidBuildRequired, ReasonAndroidBuildNotSupported, ReasonWebSessionConflict, ReasonIOSSessionConflict,
			ReasonAndroidSessionConflict, ReasonNotAvailableOnPlatform, ReasonRequestTimeout, ReasonProtocolError, ReasonComputerLocalInferenceUnavailable:
			return reason
		}
	}
	return ""
}

func isJSONBody(body []byte) bool {
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	depth := 0
	seen := false
	for {
		token, err := decoder.Token()
		if err != nil {
			return err == io.EOF && seen && depth == 0
		}
		if depth == 0 && seen {
			return false
		}
		seen = true
		if delimiter, ok := token.(json.Delim); ok {
			switch delimiter {
			case '{', '[':
				depth++
			case '}', ']':
				depth--
			}
		}
	}
}

func responseFailure(r response, code Code, message string) error {
	if r.status == 403 && strings.EqualFold(strings.TrimSpace(strings.SplitN(r.contentType, ";", 2)[0]), "text/html") && strings.TrimSpace(r.cfRay) != "" && !isJSONBody(r.body) {
		return &Error{Code: ErrEdgeBlocked, HTTPStatus: r.status, Message: "Revyl request was blocked at the network edge (HTTP 403). Check network access or contact support. Verify will not retry this request."}
	}
	return &Error{Code: code, Reason: refusalReason(r), HTTPStatus: r.status, Message: message}
}
