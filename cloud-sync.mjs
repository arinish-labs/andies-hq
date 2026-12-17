import { emptyCloud, previewCopy, mergeChanges, encodeCloud, decodeCloud } from './sync-model.mjs';
import { firebaseConfig } from './firebase-config.mjs';

const sdk = 'https://www.gstatic.com/firebasejs/11.10.0/';
export const configured = Boolean(firebaseConfig.apiKey && firebaseConfig.appId && firebaseConfig.authDomain);

export async function startCloudSync({ storageKey, readBackup, showWorkspace, showStatus }) {
  const [app, authSDK, firestore] = await Promise.all([
    import(sdk + 'firebase-app.js'), import(sdk + 'firebase-auth.js'), import(sdk + 'firebase-firestore.js')
  ]);
  const firebase = app.initializeApp(firebaseConfig);
  const auth = authSDK.getAuth(firebase);
  const db = firestore.getFirestore(firebase);
  let session;
  let generation = 0;
  let error = '';

  const differs = item => JSON.stringify(item.base.state) !== JSON.stringify(item.working);
  const report = () => showStatus({
    email: session?.user.email ?? '',
    signedIn: Boolean(auth.currentUser),
    ready: Boolean(session?.record),
    pending: Boolean(session?.record && differs(session.record)),
    busy: Boolean(session?.busy),
    offline: navigator.onLine === false || Boolean(session?.offline),
    error
  });

  function writeCache(active, record) {
    const serialized = JSON.stringify(record);
    if (localStorage.getItem(active.key) !== active.raw) throw new Error('This tab’s cloud cache changed. Reload to recover.');
    localStorage.setItem(active.key, serialized);
    active.raw = serialized;
    active.record = record;
  }

  function receive(active, remote) {
    if (active !== session || active.busy) return;
    if (active.record && remote.revision < active.record.base.revision) return;
    if (!active.record || !differs(active.record)) {
      const changed = !active.record || remote.revision !== active.record.base.revision;
      if (changed) {
        writeCache(active, { base: remote, working: remote.state });
        showWorkspace(remote.state, active.user.uid);
      }
      error = '';
      report();
    } else if (!error) flush(active);
  }

  function transaction(active, update) {
    return firestore.runTransaction(db, async tx => {
      const snapshot = await tx.get(active.ref);
      const remote = decodeCloud(snapshot.data(), readBackup);
      const result = update(remote);
      const old = encodeCloud(remote).payload;
      if (encodeCloud(result).payload === old) return remote;
      const next = { ...result, revision: remote.revision + 1 };
      tx.set(active.ref, encodeCloud(next));
      return next;
    });
  }

  async function flush(active = session) {
    if (!active?.record || active.busy || !differs(active.record) || navigator.onLine === false) return;
    const sent = active.record;
    active.busy = true;
    error = '';
    active.transientError = false;
    report();
    try {
      const result = await transaction(active, remote => mergeChanges(sent.base.state, sent.working, remote));
      if (session !== active) return;
      const working = active.record.working;
      if (working === sent.working) {
        writeCache(active, { base: result, working: result.state });
      } else {
        // Rebase edits made during the request without losing them if a remote edit conflicts.
        try {
          const rebased = mergeChanges(sent.working, working, result);
          writeCache(active, { base: result, working: rebased.state });
        } catch {
          writeCache(active, { base: { ...result, state: sent.working }, working });
        }
      }
      showWorkspace(active.record.working, active.user.uid);
    } catch (problem) {
      if (session === active) {
        active.transientError = ['unavailable', 'deadline-exceeded', 'aborted'].includes(problem.code);
        error = problem.message;
      }
    } finally {
      active.busy = false;
      if (session === active) {
        report();
        if (!error) void flush(active);
        if (active.latest) {
          try { receive(active, active.latest); } catch (problem) { error = problem.message; report(); }
        }
      }
    }
  }

  async function activate(user, ticket) {
    if (!navigator.locks) throw new Error('Cloud sync requires a browser with Web Locks support. Local mode is still available.');
    await navigator.locks.request(storageKey + '-cloud-' + user.uid, { ifAvailable: true }, async lock => {
      if (ticket !== generation) return;
      if (!lock) throw new Error('Cloud workspace is open in another tab. Close that tab, then reload.');
      const key = storageKey + '-cloud-' + user.uid;
      const raw = localStorage.getItem(key);
      const record = raw ? JSON.parse(raw) : null;
      if (record) {
        record.base.state = readBackup(JSON.stringify(record.base.state));
        record.working = readBackup(JSON.stringify(record.working));
      }
      const active = { user, key, raw, record, offline: true, ref: firestore.doc(db, 'workspaces', user.uid) };
      session = active;
      const untilSignOut = new Promise(resolve => { active.release = resolve; });
      if (record) showWorkspace(record.working, user.uid);
      report();
      active.stop = firestore.onSnapshot(active.ref, { includeMetadataChanges: true }, snapshot => {
        if (session !== active) return;
        const reconnected = active.offline && !snapshot.metadata.fromCache;
        active.offline = snapshot.metadata.fromCache;
        if (!active.offline && !snapshot.metadata.hasPendingWrites) {
          try {
            active.latest = decodeCloud(snapshot.data(), readBackup);
            if (reconnected && active.transientError) error = '';
            receive(active, active.latest);
          } catch (problem) { error = problem.message; }
        }
        report();
      }, problem => { if (session === active) { error = problem.message; report(); } });
      await untilSignOut;
    });
  }

  authSDK.onAuthStateChanged(auth, user => {
    const ticket = ++generation;
    session?.stop?.();
    session?.release?.();
    session = null;
    error = '';
    showWorkspace(null, '');
    report();
    if (user) void activate(user, ticket).catch(problem => {
      if (ticket === generation) { error = problem.message; report(); }
    });
  });
  window.addEventListener('online', () => { report(); if (session) void flush(); });
  window.addEventListener('offline', report);

  return {
    async signIn() {
      await authSDK.signInWithPopup(auth, new authSDK.GoogleAuthProvider());
    },
    signOut: () => authSDK.signOut(auth),
    save(working) {
      if (!session?.record) throw new Error('Cloud workspace is still loading.');
      if (session.copying) throw new Error('Wait for the cloud copy to finish.');
      writeCache(session, { ...session.record, working });
      report();
      if (!error) void flush();
    },
    preview(source) {
      const active = session;
      if (!active?.record || active.busy || active.offline || navigator.onLine === false || differs(active.record)) {
        throw new Error('Connect to sync and resolve pending changes before copying data.');
      }
      const revision = active.record.base.revision;
      const preview = previewCopy(source, active.record.base);
      return { ...preview, confirm: async () => {
        if (session !== active || active.busy || differs(active.record)) throw new Error('Workspace changed. Preview the copy again.');
        active.copying = active.busy = true;
        report();
        try {
          const result = await transaction(active, remote => {
            if (remote.revision !== revision) throw new Error('Cloud data changed. Preview the copy again.');
            return { ...remote, state: preview.state };
          });
          if (session === active) {
            writeCache(active, { base: result, working: result.state });
            showWorkspace(result.state, active.user.uid);
          }
        } finally {
          active.copying = active.busy = false;
          if (session === active) {
            if (active.latest) receive(active, active.latest);
            report();
          }
        }
      } };
    },
    retry() {
      if (session?.record && differs(session.record)) void flush();
      else location.reload();
    },
    async useCloudCopy() {
      const active = session;
      if (!active?.record || active.busy || !differs(active.record)) throw new Error('There are no pending changes to set aside.');
      active.copying = active.busy = true;
      report();
      try {
        const remote = decodeCloud((await firestore.getDocFromServer(active.ref)).data(), readBackup);
        if (session !== active) return;
        localStorage.setItem(active.key + '-recovery-' + new Date().toISOString() + '-' + crypto.randomUUID(), JSON.stringify(active.record.working));
        writeCache(active, { base: remote, working: remote.state });
        error = '';
        showWorkspace(remote.state, active.user.uid);
      } finally {
        active.copying = active.busy = false;
        if (session === active) {
          if (active.latest) receive(active, active.latest);
          report();
        }
      }
    },
    recovery() {
      if (!session) return [];
      const prefix = session.key + '-recovery-';
      return Object.keys(localStorage).filter(key => key.startsWith(prefix)).sort()
        .map(key => ({ name: key.slice(prefix.length), state: readBackup(localStorage.getItem(key)) }));
    }
  };
}
