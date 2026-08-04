# @nkzw/codiff-core

Reusable code diffing primitives from Codiff.

## Example

```tsx
import type { SharedWalkthroughSnapshot } from '@nkzw/codiff-core';
import { ReviewSurface } from '@nkzw/codiff-core/react';
import '@nkzw/codiff-core/styles.css';

export function Review({ snapshot }: { snapshot: SharedWalkthroughSnapshot }) {
  return <ReviewSurface snapshot={snapshot} />;
}
```

## Deferred content

A snapshot can omit large files, unchanged context and image contents. Pass a `contentLoader` to
let `ReviewSurface` request them on demand. Requests carry the snapshot's source and whitespace
preference. Keep the loader referentially stable, since a new loader reloads visible image
previews.

```tsx
import { ReviewSurface, type ReviewContentLoader } from '@nkzw/codiff-core/react';

const contentLoader: ReviewContentLoader = {
  loadImageContent: (request) => host.loadImage(request),
  loadSectionContent: (request) => host.loadSection(request),
};

<ReviewSurface contentLoader={contentLoader} snapshot={snapshot} />;
```

## Review identity

`codiff main` is a selector. After Git resolves it, the stored source keeps
the exact 40-character commit SHA that was read, not the string `main`. A
GitHub PR or GitLab MR number is also not a commit: the same PR can point at
a new head tomorrow.

`GitSha` is only a full object id. Branch names, tags, bookmarks, and PR/MR
numbers stay ordinary strings. A `Revision` carries a SHA only when it is a
commit. The working copy and index have no SHA.

`RepositoryHistory.entries` is a newest-first navigation feed. Review commit
stacks are separate parent-before-child values normalized by Core, while review
version timelines remain earlier-before-later. Consumers validate those
contracts instead of reversing provider values locally.
