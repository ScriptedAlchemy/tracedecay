// Two threads of a second project that ask the same question. One works in the
// project's folder, the other in a linked worktree. Only the second is answered.
import assert from 'node:assert/strict';

/** Starts both threads. `check` compares the host with what the browser did. */
export async function moor(there, projectId, name) {
  const branch = `berth/${name}`;
  const start = async (berth, options) => ({ berth,
    threadId: (await there.thread(`Moor ${berth}, then approve`, { folder: 'harbor', ...options })).threadId });
  const project = await start(`${name}-project`);
  const linked = await start(`${name}-linked`, { branch });
  const repository = `${there.base}/harbor`;
  return {
    harbor: { projectId, branch, project, linked },
    /** The host's own files and the agent's own record, read without T3. */
    async check() {
      const rows = (await there.machine.run(`git -C ${repository} worktree list --porcelain`)).split('\n\n')
        .map(row => Object.fromEntries(row.split('\n').map(line => line.split(/ (.*)/s, 2))));
      const checkout = rows.find(row => row.branch === `refs/heads/${branch}`)?.worktree;
      assert.ok(checkout, `T3 made no worktree on ${branch}`);
      assert.notEqual(checkout, rows[0].worktree);
      const berthsIn = async folder => (await there.machine.run(`cat '${folder}/quay/berths.ts'`))
        .split('\n').filter(line => line.startsWith('export const berth = '));
      const line = berth => `export const berth = "${berth}";`;
      assert.deepEqual(await berthsIn(checkout), [line(linked.berth)]);
      const inProject = await berthsIn(rows[0].worktree);
      assert.ok(inProject.includes(line(project.berth)) && !inProject.includes(line(linked.berth)));
      const answers = (await there.machine.run(`cat ${there.base}/profile/agent/answers.jsonl`)).split('\n')
        .map(row => JSON.parse(row)).filter(({ berth }) => berth === linked.berth || berth === project.berth);
      // The other thread asked first and with the same words. Its agent must have heard nothing.
      assert.deepEqual(answers, [{ berth: linked.berth, checkout, outcome: { outcome: 'selected', optionId: 'library-once' } }]);
      return { branch, answers };
    },
  };
}
