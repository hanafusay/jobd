import { readFileSync } from 'node:fs';

const ALLOWED_STATUS = new Set(['ok', 'error', 'warn']);

export function readResultEnvelope(filePath) {
  if (!filePath) return null;
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  try {
    return parseResultEnvelope(raw);
  } catch {
    return null;
  }
}

export function parseResultEnvelope(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`invalid envelope JSON: ${err.message}`);
  }
  validateResultEnvelope(data);
  return data;
}

export function validateResultEnvelope(data) {
  if (data.version !== 1) throw new Error('envelope version must be 1');
  if (!ALLOWED_STATUS.has(data.status)) throw new Error('invalid envelope status');
  if (typeof data.retryable !== 'boolean') throw new Error('retryable must be boolean');
  if (typeof data.zeroSideEffect !== 'boolean') throw new Error('zeroSideEffect must be boolean');
  return true;
}

export function envelopeToRunFields(envelope) {
  if (!envelope) return {};
  return {
    status: envelope.status === 'warn' ? 'warning' : envelope.status,
    zero_side_effect: envelope.zeroSideEffect ? 1 : 0,
    zeroSideEffect: envelope.zeroSideEffect,
    summary: envelope.summary ?? null,
    resume_hint: envelope.resumeHint ?? null,
    warnings_json: envelope.warnings ?? [],
    metrics_json: envelope.metrics ?? null,
    retryable: envelope.retryable,
  };
}