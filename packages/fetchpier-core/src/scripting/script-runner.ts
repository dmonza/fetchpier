import type { HttpRequest, HttpResponse, ScriptExecutionResult } from '@shared/types'
import { runFpScript } from './fp-sandbox'

export interface ScriptContext {
  request: HttpRequest
  response?: HttpResponse
  environment: Record<string, string>
  variables: Record<string, unknown>
  /** Names whose every written value is reported in `writtenValues` (see `FpSandboxInput`). */
  trackWrittenValuesOf?: ReadonlySet<string>
}

export interface ScriptRunOutcome {
  result: ScriptExecutionResult
  request: HttpRequest
  environment: Record<string, string>
  variables: Record<string, unknown>
  /** Every distinct value written to a tracked name (see `FpSandboxOutcome`). */
  writtenValues: Map<string, string[]>
}

export function executePreRequest(
  script: string,
  context: ScriptContext,
  timeoutMs?: number
): ScriptRunOutcome {
  const outcome = runFpScript({
    phase: 'pre-request',
    script,
    request: context.request,
    environment: context.environment,
    variables: context.variables,
    timeoutMs,
    trackWrittenValuesOf: context.trackWrittenValuesOf
  })
  return {
    result: outcome.result,
    request: outcome.request,
    environment: outcome.environment,
    variables: outcome.variables,
    writtenValues: outcome.writtenValues
  }
}

export function executePostResponse(
  script: string,
  context: ScriptContext,
  timeoutMs?: number
): ScriptRunOutcome {
  const outcome = runFpScript({
    phase: 'post-response',
    script,
    request: context.request,
    response: context.response,
    environment: context.environment,
    variables: context.variables,
    timeoutMs,
    trackWrittenValuesOf: context.trackWrittenValuesOf
  })
  return {
    result: outcome.result,
    request: outcome.request,
    environment: outcome.environment,
    variables: outcome.variables,
    writtenValues: outcome.writtenValues
  }
}
