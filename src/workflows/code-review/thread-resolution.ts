/**
 * Decide which prior DonMerge review threads may be auto-resolved.
 *
 * PR #6 removed "absence means fixed" inference: a finding that the model
 * simply did not repeat is not evidence of a fix. This module re-enables
 * resolution only with two independent signals:
 *
 * 1. The model explicitly listed the comment id in `resolvedComments` after
 *    being shown the comment and the new diff, and did not raise the same
 *    finding again in this run.
 * 2. The code the comment was anchored to actually changed since the comment
 *    was posted (GitHub compare between the comment's original commit and the
 *    reviewed head changes lines near the anchor, or the file was removed).
 *
 * Anything short of both stays outstanding, and the approval gate keeps
 * withholding approval for it, exactly as before.
 */

import type { ChangedFileRanges } from './github-api';
import { normalizeRuleId, normalizeSymbolName } from './issue-identity';
import type { PreviousComment, ReviewComment } from './types';

/** Lines around the anchor that a change must touch to count as addressing it. */
export const RESOLUTION_LINE_WINDOW = 10;

export interface CurrentFindingKeys {
  fingerprints: ReadonlySet<string>;
  lineComments: ReadonlyArray<Pick<ReviewComment, 'path' | 'issueKey' | 'ruleId' | 'symbolName'>>;
}

/** True when the current run raised the same finding again. */
export function isReraised(comment: PreviousComment, current: CurrentFindingKeys): boolean {
  if (comment.fingerprint && current.fingerprints.has(comment.fingerprint)) return true;
  const previousRule = comment.ruleId ? normalizeRuleId(comment.ruleId) : undefined;
  const previousSymbol = comment.symbolName ? normalizeSymbolName(comment.symbolName) : undefined;
  return current.lineComments.some((line) => {
    if (line.path !== comment.path) return false;
    if (comment.issueKey && line.issueKey === comment.issueKey) return true;
    return Boolean(
      previousRule &&
      line.ruleId &&
      normalizeRuleId(line.ruleId) === previousRule &&
      (normalizeSymbolName(line.symbolName) ?? '') === (previousSymbol ?? '')
    );
  });
}

/**
 * Signal 1: unresolved DonMerge comments the model claims are fixed, that
 * carry what resolution needs, and that were not raised again.
 */
export function selectClaimedResolutions(
  previous: PreviousComment[],
  claimedIds: readonly number[] | undefined,
  current: CurrentFindingKeys
): PreviousComment[] {
  if (!claimedIds?.length) return [];
  const claimed = new Set(claimedIds.filter((id) => Number.isInteger(id)));
  return previous.filter((comment) =>
    claimed.has(comment.id) &&
    comment.resolved !== true &&
    Boolean(comment.threadId) &&
    Boolean(comment.originalCommitId) &&
    comment.side !== 'LEFT' &&
    !isReraised(comment, current)
  );
}

/** Signal 2: the anchored code changed between the comment's commit and head. */
export function anchorChanged(
  comment: PreviousComment,
  changed: ReadonlyMap<string, ChangedFileRanges>,
  window = RESOLUTION_LINE_WINDOW
): boolean {
  const file = changed.get(comment.path);
  if (!file) return false;
  if (file.status === 'removed') return true;
  // Renames are judged by their content changes like any other file: a pure
  // rename carries no changed lines and is not evidence of a fix.
  const anchor = comment.originalLine;
  if (!file.oldRanges || typeof anchor !== 'number' || anchor <= 0) return false;
  const low = anchor - window;
  const high = anchor + window;
  return file.oldRanges.some(([start, end]) => start <= high && end >= low);
}

/**
 * Both signals together, plus the re-raise check at a renamed file's new path
 * (the current run reports findings under the new name).
 */
export function isVerifiedResolution(
  comment: PreviousComment,
  changed: ReadonlyMap<string, ChangedFileRanges>,
  current: CurrentFindingKeys
): boolean {
  if (!anchorChanged(comment, changed)) return false;
  const file = changed.get(comment.path);
  if (file && file.filename !== comment.path &&
      isReraised({ ...comment, path: file.filename, fingerprint: undefined }, current)) {
    return false;
  }
  return true;
}

/**
 * On an incremental run the model saw only the diff since the last reviewed
 * commit, so that diff itself must change code near the comment's current
 * (head) line. An outdated comment has no head line and is not resolvable here.
 */
export function incrementalDiffTouchesAnchor(
  comment: PreviousComment,
  newSideRanges: Array<[number, number]> | undefined,
  window = RESOLUTION_LINE_WINDOW
): boolean {
  const line = comment.line;
  if (!newSideRanges || typeof line !== 'number' || line <= 0) return false;
  return newSideRanges.some(([start, end]) => start <= line + window && end >= line - window);
}
