// Per-session data survives view switches. Only ready/busy/idle change run membership.
(function (root) {
  'use strict';
  function createSessions() {
    const runningSessions = new Set();
    const streams = new Map();
    const lastSeqBySession = new Map();

    function ready(ids) {
      runningSessions.clear();
      for (const id of ids || []) if (id) runningSessions.add(id);
      for (const id of streams.keys()) if (!runningSessions.has(id)) streams.delete(id);
    }
    function begin(id) {
      if (!id) return;
      runningSessions.add(id);
      streams.delete(id);
    }
    function finish(id) {
      if (!id) return ready([]);
      runningSessions.delete(id);
      streams.delete(id);
    }
    function stream(id) {
      if (!streams.has(id)) streams.set(id, { reason: '', text: '' });
      return streams.get(id);
    }
    function observe(id, seq) {
      if (id && seq > (lastSeqBySession.get(id) || 0)) lastSeqBySession.set(id, seq);
    }
    return { runningSessions, streams, lastSeqBySession, ready, begin, finish, stream, observe };
  }
  if (typeof module === 'object' && module.exports) module.exports = createSessions;
  else root.createSessions = createSessions;
})(globalThis);
