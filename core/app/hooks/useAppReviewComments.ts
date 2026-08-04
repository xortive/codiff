import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import type { CodiffAgentBackend } from '../../config/types.ts';
import type {
  LocalReviewNote,
  ProviderCommentDraft,
  ReviewComment,
  ReviewCommentCreation,
  ReviewDraft,
} from '../../lib/app-types.ts';
import {
  getReviewCommentRangeProps,
  getReviewDraftLineText,
  isLocalReviewNote,
  isProviderCommentDraft,
  isProviderInlineComment,
  isReviewDraft,
  mergeSavedReviewDrafts,
} from '../../lib/review-comments.ts';
import type { RepositoryState, ReviewAssistantRequest } from '../../types.ts';
import { useReviewCommentDrafts } from './useReviewCommentDrafts.ts';

type UseAppReviewCommentsOptions = {
  agentId?: CodiffAgentBackend;
  draftKind: ReviewDraft['kind'];
  initialReviewComments?: ReadonlyArray<ReviewComment>;
  isSubmittingReview?: boolean;
  onCommentFileChange: (filePath: string) => void;
  stateRef: RefObject<RepositoryState | null>;
};

export function useAppReviewComments({
  agentId = 'codex',
  draftKind,
  initialReviewComments = [],
  isSubmittingReview = false,
  onCommentFileChange,
  stateRef,
}: UseAppReviewCommentsOptions) {
  const [reviewComments, setReviewComments] =
    useState<ReadonlyArray<ReviewComment>>(initialReviewComments);
  const commentDrafts = useReviewCommentDrafts({
    comments: reviewComments,
    draftKind,
    onCommentFileChange,
    setComments: setReviewComments,
  });
  const {
    activeReviewCommentDraftRef,
    createComment: addComment,
    deleteComment: deleteLocalComment,
    reviewCommentsRef,
    updateActiveReviewCommentDraft,
    updateComment: updateLocalComment,
  } = commentDrafts;

  const createComment = useCallback(
    (comment: ReviewCommentCreation) => {
      const state = stateRef.current;
      const source = state?.source;
      if (state?.draftScope && !comment.threadId) {
        comment = { ...comment, lineText: getReviewDraftLineText(state, comment) };
      }
      addComment(
        source?.type === 'pull-request' && source.headSha
          ? { ...comment, reviewedBase: source.baseSha, reviewedHead: source.headSha }
          : comment,
      );
    },
    [addComment, stateRef],
  );

  // The editor owns its text until blur. Persist each change while keeping that
  // fast path and compare against the last body this editor actually saved.
  const editing = useRef<{ body: string; id: string; scope: string } | null>(null);
  useEffect(() => {
    const reload = () => {
      const scope = stateRef.current?.draftScope;
      if (
        !scope ||
        !window.codiff.readReviewDrafts ||
        isSubmittingReview ||
        activeReviewCommentDraftRef.current
      ) {
        return;
      }
      let saved;
      try {
        saved = window.codiff.readReviewDrafts(scope);
      } catch {
        // Keep the current review usable if its background refresh fails.
        return;
      }
      if (!saved) {
        return;
      }
      const before = reviewCommentsRef.current;
      const after = mergeSavedReviewDrafts(
        saved,
        before,
        stateRef.current?.source.type === 'pull-request' ? 'provider-draft' : 'local-note',
      );
      const prior = new Set(before);
      const next = new Set(after);
      const paths = new Set(
        [...before.filter((c) => !next.has(c)), ...after.filter((c) => !prior.has(c))].map(
          (c) => c.filePath,
        ),
      );
      if (!paths.size) {
        return;
      }
      editing.current = null;
      reviewCommentsRef.current = after;
      setReviewComments(after);
      for (const path of paths) {
        onCommentFileChange(path);
      }
    };
    window.addEventListener('focus', reload);
    return () => window.removeEventListener('focus', reload);
  }, [
    stateRef,
    activeReviewCommentDraftRef,
    reviewCommentsRef,
    onCommentFileChange,
    isSubmittingReview,
  ]);

  const persist = useCallback(
    (id: string, body: string) => {
      const scope = stateRef.current?.draftScope;
      const comment = reviewCommentsRef.current.find((candidate) => candidate.id === id);
      if (
        !scope ||
        !window.codiff.changeReviewDraft ||
        !comment ||
        !isReviewDraft(comment) ||
        comment.threadId
      ) {
        return;
      }
      const previous =
        editing.current?.scope === scope && editing.current.id === id
          ? editing.current.body
          : comment.body;
      if (body === previous) {
        return;
      }
      const {
        filePath,
        lineNumber,
        lineText,
        reviewedBase,
        reviewedHead,
        sectionId,
        side,
        startLineNumber,
        startSide,
      } = comment;
      window.codiff.changeReviewDraft(
        scope,
        id,
        previous.trim() ? previous : null,
        body.trim()
          ? {
              body,
              filePath,
              id,
              lineNumber,
              lineText,
              reviewedBase,
              reviewedHead,
              sectionId,
              side,
              startLineNumber,
              startSide,
            }
          : null,
      );
      editing.current = { body, id, scope };
    },
    [stateRef, reviewCommentsRef],
  );

  const onDraftChange = useCallback(
    (draft: Pick<ReviewComment, 'body' | 'id'> | null) => {
      if (draft) {
        try {
          persist(draft.id, draft.body);
        } catch (error) {
          window.alert(String(error));
        }
      }
      updateActiveReviewCommentDraft(draft);
    },
    [persist, updateActiveReviewCommentDraft],
  );

  const updateComment = useCallback(
    (id: string, body: string) => {
      try {
        persist(id, body);
      } catch (error) {
        window.alert(String(error));
        return;
      }
      updateLocalComment(id, body);
      editing.current = null;
    },
    [persist, updateLocalComment],
  );

  const deleteComment = useCallback(
    (id: string) => {
      try {
        persist(id, '');
      } catch (error) {
        window.alert(String(error));
        return;
      }
      deleteLocalComment(id);
      editing.current = null;
    },
    [persist, deleteLocalComment],
  );

  const updateCodexReply = useCallback(
    (commentId: string, filePath: string, codexReply: NonNullable<ReviewDraft['codexReply']>) => {
      setReviewComments((current) =>
        current.map((comment) =>
          comment.id === commentId && isReviewDraft(comment)
            ? {
                ...comment,
                codexReply,
              }
            : comment,
        ),
      );
      onCommentFileChange(filePath);
    },
    [onCommentFileChange],
  );

  const askCodex = useCallback(
    (comment: ReviewDraft) => {
      const currentState = stateRef.current;
      if (
        !currentState ||
        comment.body.trim().length === 0 ||
        comment.codexReply?.status === 'loading'
      ) {
        return;
      }

      const request: ReviewAssistantRequest = {
        comment: {
          body: comment.body,
          filePath: comment.filePath,
          ...(comment.lineNumber != null ? { lineNumber: comment.lineNumber } : {}),
          sectionId: comment.sectionId,
          ...(comment.side ? { side: comment.side } : {}),
          ...getReviewCommentRangeProps(comment),
        },
        source: currentState.source,
      };

      updateCodexReply(comment.id, comment.filePath, { agentId, status: 'loading' });
      void window.codiff
        .askReviewAssistant(request)
        .then((result) => {
          updateCodexReply(
            comment.id,
            comment.filePath,
            result.status === 'ready'
              ? {
                  agentId: result.agentId,
                  body: result.reply,
                  status: 'ready',
                }
              : {
                  agentId: result.agentId,
                  error: result.reason,
                  status: 'error',
                },
          );
        })
        .catch((error: unknown) => {
          updateCodexReply(comment.id, comment.filePath, {
            agentId,
            error: error instanceof Error ? error.message : String(error),
            status: 'error',
          });
        });
    },
    [agentId, stateRef, updateCodexReply],
  );

  const localReviewNotes = reviewComments.filter(isLocalReviewNote);
  const providerDrafts = reviewComments.filter(isProviderCommentDraft);
  const providerInlineComments = reviewComments.filter(isProviderInlineComment);
  const setLocalReviewNotes = useCallback<Dispatch<SetStateAction<ReadonlyArray<LocalReviewNote>>>>(
    (update) => {
      setReviewComments((current) => {
        const currentNotes = current.filter(isLocalReviewNote);
        const nextNotes = typeof update === 'function' ? update(currentNotes) : update;
        return [...current.filter((comment) => !isLocalReviewNote(comment)), ...nextNotes];
      });
    },
    [],
  );
  const setProviderDrafts = useCallback<
    Dispatch<SetStateAction<ReadonlyArray<ProviderCommentDraft>>>
  >((update) => {
    setReviewComments((current) => {
      const currentDrafts = current.filter(isProviderCommentDraft);
      const nextDrafts = typeof update === 'function' ? update(currentDrafts) : update;
      return [...current.filter((comment) => !isProviderCommentDraft(comment)), ...nextDrafts];
    });
  }, []);

  return {
    ...commentDrafts,
    askCodex,
    createComment,
    deleteComment,
    localReviewNotes,
    providerDrafts,
    providerInlineComments,
    reviewComments,
    setLocalReviewNotes,
    setProviderDrafts,
    setReviewComments,
    updateActiveReviewCommentDraft: onDraftChange,
    updateComment,
  };
}
