export type ValidatorPurpose = 'conciseness' | 'metadata_leak' | 'identifier_safety';

export interface ValidationIssue {
  purpose: ValidatorPurpose;
  code: string;
  label?: string;
  message: string;
}

export function firstIssueMessage(issues: readonly ValidationIssue[]): string | undefined {
  return issues.length > 0 ? issues[0]!.message : undefined;
}

export function assertNoIssues(issues: readonly ValidationIssue[]): void {
  if (issues.length > 0) {
    throw new Error(issues[0]!.message);
  }
}
