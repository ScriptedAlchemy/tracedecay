// Check with node plugin/t3/tla/checkFileIsolation.mjs.
// A walk leads to a landmark of the square, a project's gate or a file's door.
// Projects refresh while it is under way, and either refresh can withdraw the
// project it leads to. A walk may end early only when its destination is gone.
// The page that holds a door is read before the door's street is on the map, and
// a refresh can land between the two.
type Destination = 'landmark' | 'gate' | 'door';
let to: Destination;
let left = 2;
let refreshes = 0;
let listed = true;
let read = true;
let onMap: boolean;
let doorStands = true; // the truth about the door, which the page and the map have to follow
let walking = true;

const stands = () => to === 'landmark' || (to === 'gate' && listed) || (to === 'door' && (onMap || read));
export const step = () => {
  if (!walking || left === 0) return;
  left -= 1;
  if (left === 0) walking = false;
};
const refresh = () => {
  refreshes += 1;
  walking = walking && stands();
};
export const admitStreet = () => {
  if (read) onMap = true;
};
export const refreshProjects = () => {
  if (refreshes < 2) refresh();
};
export const replaceStreets = () => {
  if (refreshes === 2) return;
  doorStands = false;
  read = false;
  onMap = false;
  refresh();
};
export const withdrawProject = () => {
  if (refreshes === 2) return;
  listed = false;
  doorStands = false;
  read = false;
  onMap = false;
  refresh();
};

const destinationStands = () => to === 'landmark' || (to === 'gate' ? listed : doorStands);
export const aWalkEndsAtItsDestinationOrWithoutOne = () => walking || left === 0 || !destinationStands();
export const noWalkLeadsNowhere = () => !walking || destinationStands();
