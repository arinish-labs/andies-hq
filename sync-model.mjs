import { blank } from './model.mjs';

export const emptyCloud = () => ({ revision: 0, state: blank(), deletedTasks: [], deletedProjects: [] });
const index = records => new Map(records.map(record => [record.id, record]));
const equal = (left, right) => left === right || Boolean(left && right &&
  Object.keys(left).length === Object.keys(right).length &&
  Object.keys(left).every(key => Object.hasOwn(right, key) && left[key] === right[key]));

export function previewCopy(source, cloud) {
  const copy = structuredClone(cloud.state);
  let skipped = 0;
  const add = (incoming, current, deleted, allowed = () => true) => {
    const existing = index(current);
    const blocked = new Set(deleted);
    for (const record of incoming) {
      if (existing.has(record.id) || blocked.has(record.id) || !allowed(record)) skipped++;
      else current.push(record);
    }
  };
  add(source.projects, copy.projects, cloud.deletedProjects);
  const projects = index(copy.projects);
  const sourceProjects = index(source.projects);
  add(source.tasks, copy.tasks, cloud.deletedTasks, task =>
    !task.project || (projects.get(task.project)?.area === task.area &&
      equal(projects.get(task.project), sourceProjects.get(task.project))));
  return { state: copy, tasks: copy.tasks.length - cloud.state.tasks.length,
    projects: copy.projects.length - cloud.state.projects.length, skipped };
}

export function mergeChanges(base, working, cloud) {
  const merge = (before, after, latest, deleted) => {
    const original = index(before);
    const desired = index(after);
    const current = index(latest);
    const tombstones = new Set(deleted);
    for (const id of new Set([...original.keys(), ...desired.keys()])) {
      const old = original.get(id);
      const next = desired.get(id);
      const remote = current.get(id);
      if (equal(old, next)) continue;
      if (tombstones.has(id)) {
        if (next) throw new Error('A record you edited was deleted on another device.');
        continue;
      }
      if (equal(next, remote)) continue;
      if (!equal(old, remote)) throw new Error('The same record changed on another device.');
      if (next) current.set(id, next);
      else {
        current.delete(id);
        tombstones.add(id);
      }
    }
    return [[...current.values()], [...tombstones]];
  };

  const [projects, deletedProjects] = merge(base.projects, working.projects, cloud.state.projects, cloud.deletedProjects);
  const [tasks, deletedTasks] = merge(base.tasks, working.tasks, cloud.state.tasks, cloud.deletedTasks);
  const byProject = index(projects);
  if (tasks.some(task => task.project && byProject.get(task.project)?.area !== task.area)) {
    throw new Error('A task and its project changed on different devices.');
  }
  return {
    revision: cloud.revision, deletedTasks, deletedProjects,
    state: { ...cloud.state, projects, tasks,
      quickArea: base.quickArea === working.quickArea ? cloud.state.quickArea : working.quickArea }
  };
}

export function encodeCloud(cloud) {
  const { revision, ...body } = cloud;
  const payload = JSON.stringify(body);
  if (new TextEncoder().encode(payload).length > 800000) {
    throw new Error('The cloud workspace exceeds 800 KB. Export a backup and reduce its size before retrying.');
  }
  return { revision, payload };
}

export function decodeCloud(document, readBackup) {
  if (!document) return emptyCloud();
  const { state, deletedTasks, deletedProjects } = JSON.parse(document.payload);
  const ids = value => Array.isArray(value) && value.every(id => typeof id === 'string');
  if (!Number.isSafeInteger(document.revision) || document.revision < 1 || !ids(deletedTasks) || !ids(deletedProjects)) {
    throw new Error('The cloud workspace has an invalid format.');
  }
  return { revision: document.revision, state: readBackup(JSON.stringify(state)), deletedTasks, deletedProjects };
}
