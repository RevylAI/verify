import { RevylClient, apiError, appUrl, edgeBlockedError, parseJson, sessionViewerUrl } from './api/client.js';
import type { DeviceSessionDetail } from './api/types.js';
import { VerifyError } from './errors.js';
import { credentialsForUse } from './open.js';
import { FINAL_STATUSES } from './session.js';

export interface SessionReportStep {
  /** The step's kind, such as 'instruction' or 'validation'; on a computer 'exec', 'file_read', 'file_write', 'app_session' and the like. */
  type: string;
  description: string | null;
  /**
   * 'passed', 'failed', 'warning', 'pending' or 'running'. A computer's steps are 'passed', 'failed', 'running' or 'unknown',
   * and an app session it hosted has that session's status, such as 'completed'.
   */
  status: string;
  /** Whether the step passed, or null when Revyl recorded no verdict. */
  passed: boolean | null;
  /** Revyl's reasoning for the verdict. */
  reasoning: string | null;
  error: string | null;
}

export interface SessionReport {
  id: string;
  /** The session's page in Revyl, with its recording. */
  viewerUrl: string;
  /** 'web', 'ios', 'android', 'macos' or 'linux'. */
  platform: string | null;
  /** The session's status, such as 'running', 'completed' or 'failed'. */
  status: string;
  /** Whether the status is final: completed, failed, cancelled or timeout. */
  finished: boolean;
  /** Why the session failed, when Revyl recorded a reason. */
  error: string | null;
  startedAt: string | null;
  endedAt: string | null;
  /**
   * The steps in Revyl's report, in the order they ran; empty for a session without a report yet. A Mac or Linux computer's are
   * what its session page lists: each command (type 'exec'), file and process operation, and each app session it hosted
   * (type 'app_session', its id in the description, for report(id)).
   */
  steps: SessionReportStep[];
}

export interface ReportOptions {
  backendUrl?: string;
  appUrl?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ReportStepRecord = {
  step_type?: unknown;
  step_description?: unknown;
  status?: unknown;
  effective_status?: unknown;
  success?: unknown;
  validation_result?: unknown;
  validation_reasoning?: unknown;
  error_message?: unknown;
  execution_order?: unknown;
};

/**
 * Reads a session's outcome and steps from Revyl, including after the process that ran it exited.
 * Pass the session id, such as session.id or the id at the end of its viewer link.
 */
export async function report(sessionId: string, options: ReportOptions = {}): Promise<SessionReport> {
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) {
    throw new VerifyError('INVALID_ARGUMENT', 'report() takes a Revyl session id (a UUID), such as session.id or the id at the end of the session link.');
  }
  appUrl(options.appUrl);
  const credentials = await credentialsForUse(options);
  const client = new RevylClient({ token: credentials.token, organizationId: credentials.organizationId, backendUrl: options.backendUrl });
  const sessionPath = `/api/v1/execution/device-sessions/${encodeURIComponent(sessionId)}`;
  const sessionResponse = await client.send('GET', sessionPath);
  if (sessionResponse.status === 404 && !edgeBlockedError(sessionResponse)) {
    throw new VerifyError(
      'NOT_FOUND',
      `Revyl has no session ${sessionId} in this API key's organization at ${client.backendUrl}. Check the id and the API key.`,
      { httpStatus: 404 },
    );
  }
  if (sessionResponse.status < 200 || sessionResponse.status >= 300) throw apiError('GET', sessionPath, sessionResponse);
  const detail = parseJson<(DeviceSessionDetail & { started_at?: unknown; ended_at?: unknown }) | null>(sessionResponse, `GET ${sessionPath}`);
  if (!detail || typeof detail !== 'object' || typeof detail.status !== 'string') {
    throw new VerifyError('API_ERROR', `Revyl returned a session without a status for GET ${sessionPath}.`);
  }

  const platform = text(detail.platform);
  const finished = FINAL_STATUSES.has(detail.status);
  const computer = platform === 'macos' || platform === 'linux';
  const summary = {
    id: sessionId,
    viewerUrl: sessionViewerUrl(sessionId, computer ? 'computer' : undefined, options.appUrl, client.backendUrl),
    platform,
    status: detail.status,
    finished,
    error: text(detail.error_message),
    startedAt: text(detail.started_at),
    endedAt: text(detail.ended_at),
  };
  if (computer) return { ...summary, steps: await computerSteps(client, sessionId, finished) };

  const reportPath = `/api/v1/reports-v3/reports/by-session/${encodeURIComponent(sessionId)}/context`;
  const reportResponse = await client.send('GET', reportPath, { query: { include_steps: 'true', include_actions: 'false', include_llm_calls: 'false' } });
  let records: ReportStepRecord[] = [];
  if (reportResponse.status !== 404 || edgeBlockedError(reportResponse)) {
    if (reportResponse.status < 200 || reportResponse.status >= 300) throw apiError('GET', reportPath, reportResponse);
    const steps = parseJson<{ steps?: unknown } | null>(reportResponse, `GET ${reportPath}`)?.steps;
    if (steps != null && !Array.isArray(steps)) throw new VerifyError('API_ERROR', `Revyl returned a report whose steps are not a list for GET ${reportPath}.`);
    records = (steps ?? []).filter((step): step is ReportStepRecord => typeof step === 'object' && step !== null);
  }
  const order = (step: ReportStepRecord) => (typeof step.execution_order === 'number' ? step.execution_order : Number.POSITIVE_INFINITY);
  return {
    ...summary,
    steps: [...records].sort((a, b) => order(a) - order(b)).map((step) => ({
      type: text(step.step_type) ?? 'step',
      description: text(step.step_description),
      status: text(step.effective_status) ?? text(step.status) ?? 'unknown',
      passed: typeof step.validation_result === 'boolean' ? step.validation_result : typeof step.success === 'boolean' ? step.success : null,
      reasoning: text(step.validation_reasoning),
      error: text(step.error_message),
    })),
  };
}

const OPERATION_TITLES: Record<string, string> = {
  exec: 'Ran a command',
  file_read: 'Read a file',
  file_write: 'Wrote a file',
  file_stat: 'Inspected a file',
  process_list: 'Listed processes',
  process_inspect: 'Inspected a process',
  process_terminate: 'Terminated a process',
};

type ComputerOperationRecord = {
  kind?: unknown;
  started_at?: unknown;
  outcome?: unknown;
  error_code?: unknown;
  observed_exit_code?: unknown;
  summary?: { exit_code?: unknown } | null;
  command_display?: unknown;
};

type HostedSessionRecord = { id?: unknown; platform?: unknown; app_name?: unknown; status?: unknown; created_at?: unknown };

/** The steps the session page lists for a computer: each command, file and process operation, and each app session it hosted. */
async function computerSteps(client: RevylClient, sessionId: string, finished: boolean): Promise<SessionReportStep[]> {
  const read = async <T>(suffix: string, key: string): Promise<T[]> => {
    const path = `/api/v1/computer-runs/${encodeURIComponent(sessionId)}${suffix}`;
    const response = await client.send('GET', path);
    if (response.status < 200 || response.status >= 300) throw apiError('GET', path, response);
    const list = parseJson<Record<string, unknown> | null>(response, `GET ${path}`)?.[key];
    if (list != null && !Array.isArray(list)) throw new VerifyError('API_ERROR', `Revyl returned a computer report whose ${key} are not a list for GET ${path}.`);
    return (list ?? []).filter((item): item is T => typeof item === 'object' && item !== null);
  };
  const [operations, sessions] = await Promise.all([read<ComputerOperationRecord>('', 'steps'), read<HostedSessionRecord>('/sessions', 'sessions')]);
  const steps: { at: number; step: SessionReportStep }[] = operations.map((operation) => {
    const kind = text(operation.kind) ?? 'operation';
    const outcome = text(operation.outcome) ?? 'started';
    const exitCode = typeof operation.summary?.exit_code === 'number' ? operation.summary.exit_code : typeof operation.observed_exit_code === 'number' ? operation.observed_exit_code : null;
    const errorCode = text(operation.error_code);
    return {
      at: Date.parse(text(operation.started_at) ?? ''),
      step: {
        type: kind,
        description: text(operation.command_display) ?? OPERATION_TITLES[kind] ?? kind,
        status: outcome === 'succeeded' ? 'passed' : outcome === 'started' ? (finished ? 'unknown' : 'running') : 'failed',
        passed: outcome === 'succeeded' ? true : outcome === 'failed' || outcome === 'timed_out' ? false : null,
        reasoning: null,
        error: errorCode ? `${errorCode}${exitCode !== null && exitCode !== 0 ? `: exit code ${exitCode}` : ''}` : outcome === 'started' && finished ? 'no result recorded' : null,
      },
    };
  });
  for (const session of sessions) {
    const id = text(session.id);
    if (!id) continue;
    const name = text(session.app_name);
    steps.push({
      at: Date.parse(text(session.created_at) ?? ''),
      step: {
        type: 'app_session',
        description: `${text(session.platform) ?? 'app'} session ${id}${name ? `: ${name}` : ''}`,
        status: text(session.status) ?? 'unknown',
        passed: null,
        reasoning: null,
        error: null,
      },
    });
  }
  return steps.sort((a, b) => (Number.isNaN(a.at) ? Infinity : a.at) - (Number.isNaN(b.at) ? Infinity : b.at)).map(({ step }) => step);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}
