// Check with `node plugin/t3/tla/checkModels.mjs`.
// A walk leads to a landmark of the square, a project's gate or a file's door.
// Projects refresh while it is under way, and either refresh can withdraw the
// project it leads to. A walk may end early only when its destination is gone.
type Destination = 'landmark' | 'gate' | 'door';
let to: Destination;
let left = 2;
let refreshes = 0;
let listed = true;
let opened = true;
let doorStands = true; // the truth about the door, which `opened` has to follow
let walking = true;

const stands = () => to === 'landmark' || (to === 'gate' && listed) || (to === 'door' && opened);
export const step = () => {
  if (!walking || left === 0) return;
  left -= 1;
  if (left === 0) walking = false;
};
const refresh = () => {
  refreshes += 1;
  walking = walking && stands();
};
export const refreshProjects = () => {
  if (refreshes < 2) refresh();
};
export const replaceStreets = () => {
  if (refreshes === 2) return;
  doorStands = false;
  opened = false;
  refresh();
};
export const withdrawProject = () => {
  if (refreshes === 2) return;
  listed = false;
  doorStands = false;
  opened = false;
  refresh();
};

export const aWalkEndsAtItsDestinationOrWithoutOne = () => walking || left === 0 || !stands();
export const noWalkLeadsNowhere = () => !walking || stands();
export const noWalkLeadsToAReplacedDoor = () => !walking || to !== 'door' || doorStands;
