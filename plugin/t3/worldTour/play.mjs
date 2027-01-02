import { join } from 'node:path';
import { checkout } from './checkout.mjs';
import { film } from './film.mjs';
import { measure } from './measure.mjs';
import { scratch } from './scratch.mjs';
import { openWorld, smallProjects } from './session.mjs';
import { tour } from './tour.mjs';

// T3 admits one plugin host per process. The command line starts this file once per world.
const plan = JSON.parse(process.argv[2]);
const { command, repo, out: output, name: project, viewport } = plan;
await scratch(async directory => {
  const tree = checkout(repo);
  const projects = [{ id: project, root: repo }, ...await smallProjects(directory, (plan.projects ?? 1) - 1)];
  await openWorld({ projects, viewport, ...(command === 'film' && { video: join(output, 'video') }) }, world => {
    console.log(`${project} ${tree.revision.slice(0, 12)} · ${tree.paths.length} files · ${world.renderer} · Chromium ${world.chromium}`);
    return ({ tour, film, measure })[command](world, { ...plan, project, output, checkout: tree });
  });
});
// The host can leave idle handles behind.
process.exit();
