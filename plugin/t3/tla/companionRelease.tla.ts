// Check with `node plugin/t3/tla/checkModels.mjs`.
// The standalone release and the remotes run of a tag end in either order. Each
// then starts the companion release, which decides as `resolvePublication` does
// in scripts/companion-publication.mjs.
let isPublic = false;
let remotes: 'running' | 'qualified' | 'failed' = 'running';
let releaseTold = false;
let remotesTold = false;
let companion: 'not started' | 'waiting' | 'published' | 'failed' = 'not started';

const start = () => {
  if (companion === 'published') return;
  if (!isPublic) companion = 'waiting';
  else if (remotes === 'qualified') companion = 'published';
  else companion = remotes === 'running' ? 'waiting' : 'failed';
};
export const releaseBecomesPublic = () => { isPublic = true; };
export const remotesPass = () => { if (remotes === 'running') remotes = 'qualified'; };
export const remotesFail = () => { if (remotes === 'running') remotes = 'failed'; };
export const releaseStartsCompanion = () => {
  if (!isPublic || releaseTold) return;
  releaseTold = true;
  start();
};
export const remotesStartCompanion = () => {
  if (remotes === 'running' || remotesTold) return;
  remotesTold = true;
  start();
};

export const aMissingCompanionIsNeverGreen = () =>
  !releaseTold || !remotesTold || companion === (remotes === 'qualified' ? 'published' : 'failed');
export const onlyAPublicQualifiedTagPublishes = () =>
  companion !== 'published' || (isPublic && remotes === 'qualified');
export const itFailsOnlyWhenNothingCanQualify = () => companion !== 'failed' || remotes === 'failed';
