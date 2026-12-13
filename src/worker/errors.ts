// Errors that mean "the judge failed", never "the contestant's code failed"
// (CLAUDE.md invariant #6). The worker releases its lease and rethrows these, so
// BullMQ retries; contestant failures are verdicts and are committed instead.

/** Docker daemon, database or disk failure. Retried with backoff. */
export class InfraError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'InfraError';
  }
}

/** Another worker holds a live lease on this submission. */
export class LeaseHeld extends Error {
  constructor(submissionId: string, readonly leaseUntil: Date | null) {
    super(`Submission ${submissionId} is leased by another worker until ${leaseUntil?.toISOString() ?? 'unknown'}`);
    this.name = 'LeaseHeld';
  }
}

/**
 * The API accepted a submission (problem or language) that this worker doesn't know:
 * the two run different versions (version skew, ARCHITECTURE.md §4.3). Not the
 * contestant's fault, so never a verdict: an InfraError, retried with backoff, by when
 * an up-to-date worker usually takes it.
 */
export class VersionSkew extends InfraError {
  constructor(message: string) {
    super(message);
    this.name = 'VersionSkew';
  }
}
