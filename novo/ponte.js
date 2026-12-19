/* =====================================================================
   PONTE DO PODER DO DEDO (substitui o Firebase)
   ---------------------------------------------------------------------
   O organizador (a tela que cria a partida) guarda a partida inteira.
   Os celulares mandam as jogadas para ele por um servidor MQTT público
   e gratuito, e ele devolve o estado da partida para todos.
   Ligamos em 3 servidores ao mesmo tempo: se um cair, os outros seguem.
   Passa pela ponte: código da partida, nomes digitados, cartas, regras,
   avisos do jogo e mensagens do chat. As fotos NÃO passam: ficam só no
   celular de quem tirou.
   Oferece o mesmo jeito de usar do Firebase (db.ref(...).set/update/
   once/on/push/remove), para o resto do jogo quase não mudar.
   ===================================================================== */
(function () {
  'use strict';

  var BROKERS = [
    'wss://broker.emqx.io:8084/mqtt',
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://mqtt.eclipseprojects.io:443/mqtt'
  ];
  var NS = 'opoderdodedo-veloso-v7/';
  var LOCAL_ONLY = { photo: true };        // campos que nunca saem do aparelho
  var TIMESTAMP = { '.sv': 'timestamp' };
  var RETRY_MS = 2500;                     // reenvia jogada sem confirmação
  var WAIT_MS = 12000;                     // espera pela partida depois de conectar (servidores lentos)

  function rid(n) {
    var s = '', a = 'abcdefghijklmnopqrstuvwxyz0123456789';
    for (var i = 0; i < (n || 10); i++) s += a[Math.floor(Math.random() * a.length)];
    return s;
  }
  var myId = rid(12);

  // ---------- utilidades de árvore ----------
  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function parts(p) { return String(p || '').split('/').filter(function (x) { return x !== ''; }); }
  function getAt(obj, ps) {
    var cur = obj;
    for (var i = 0; i < ps.length; i++) {
      if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
      cur = cur[ps[i]];
    }
    return cur;
  }
  // devolve a nova raiz
  function setAt(root, ps, v) {
    if (ps.length === 0) return (v === null || v === undefined) ? undefined : v;
    if (root === null || root === undefined || typeof root !== 'object') {
      if (v === null || v === undefined) return root;
      root = {};
    }
    var cur = root;
    for (var i = 0; i < ps.length - 1; i++) {
      var k = ps[i];
      if (cur[k] === null || cur[k] === undefined || typeof cur[k] !== 'object') {
        if (v === null || v === undefined) return root;
        cur[k] = {};
      }
      cur = cur[k];
    }
    var last = ps[ps.length - 1];
    if (v === null || v === undefined) {
      if (Array.isArray(cur)) cur.splice(Number(last), 1); else delete cur[last];
    } else {
      cur[last] = v;
    }
    return root;
  }
  function resolveTs(v) {
    if (v === null || typeof v !== 'object') return v;
    if (v['.sv'] === 'timestamp' && Object.keys(v).length === 1) return Date.now();
    if (Array.isArray(v)) return v.map(resolveTs);
    var o = {};
    Object.keys(v).forEach(function (k) { if (v[k] !== undefined) o[k] = resolveTs(v[k]); });
    return o;
  }
  // tira os campos locais (foto) antes de mandar pela ponte
  function stripLocal(v) {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(stripLocal);
    var o = {};
    Object.keys(v).forEach(function (k) { if (!LOCAL_ONLY[k]) o[k] = stripLocal(v[k]); });
    return o;
  }
  // guarda os campos locais para reaplicar depois que chega o estado do organizador
  function collectLocal(v, base, out) {
    if (v === null || typeof v !== 'object') return;
    Object.keys(v).forEach(function (k) {
      if (LOCAL_ONLY[k]) { if (v[k] !== null && v[k] !== undefined) out.push({ p: base.concat([k]), v: v[k] }); }
      else collectLocal(v[k], base.concat([k]), out);
    });
  }
  // ordena as chaves como o Firebase faz (jogadores na ordem de entrada)
  function sorted(v) {
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(sorted);
    var o = {};
    Object.keys(v).sort().forEach(function (k) { o[k] = sorted(v[k]); });
    return o;
  }
  // id no estilo push() do Firebase: em ordem de tempo
  var PUSH_CHARS = '-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz';
  var lastPush = 0, lastRand = [];
  function pushId() {
    var now = Date.now(), dup = now === lastPush; lastPush = now;
    var t = new Array(8), i;
    for (i = 7; i >= 0; i--) { t[i] = PUSH_CHARS.charAt(now % 64); now = Math.floor(now / 64); }
    var id = t.join('');
    if (!dup) { for (i = 0; i < 12; i++) lastRand[i] = Math.floor(Math.random() * 64); }
    else { for (i = 11; i >= 0 && lastRand[i] === 63; i--) lastRand[i] = 0; lastRand[i]++; }
    for (i = 0; i < 12; i++) id += PUSH_CHARS.charAt(lastRand[i]);
    return id;
  }

  // ---------- aplicar jogadas ----------
  function applyOp(game, op) {
    var ps = parts(op.p);
    if (op.k === 'set') return setAt(game, ps, clone(op.v));
    if (op.k === 'upd') {
      Object.keys(op.v || {}).forEach(function (k) { game = setAt(game, ps.concat(parts(k)), clone(op.v[k])); });
      return game;
    }
    if (op.k === 'app') {
      var arr = getAt(game, ps);
      if (!Array.isArray(arr)) arr = (arr && typeof arr === 'object') ? Object.keys(arr).sort().map(function (k) { return arr[k]; }) : [];
      else arr = arr.slice();
      if (op.u && arr.some(function (x) { return x && x[op.u] === op.v[op.u]; })) return game;
      arr.push(clone(op.v));
      if (op.max && arr.length > op.max) arr = arr.slice(arr.length - op.max);
      return setAt(game, ps, arr);
    }
    return game;
  }
  function verGt(a, b) {
    if (!b) return true;
    if (a.c !== b.c) return a.c > b.c;
    if (a.s !== b.s) return a.s > b.s;
    return false;
  }

  // ---------- conexão com os servidores ----------
  var clients = [], seen = {}, seenList = [], connectedOnce = false, connectWaiters = [];
  function hasMqtt() { return typeof window.mqtt !== 'undefined' && typeof window.mqtt.connect === 'function'; }
  function anyUp() { return clients.some(function (c) { return c.connected; }); }
  function markSeen(m) {
    if (seen[m]) return true;
    seen[m] = 1; seenList.push(m);
    if (seenList.length > 3000) delete seen[seenList.shift()];
    return false;
  }
  function publish(topic, obj, retain) {
    if (obj && obj.m) markSeen(obj.m);
    var payload = obj === '' ? '' : JSON.stringify(obj);
    clients.forEach(function (c) {
      try { c.publish(topic, payload, { qos: 0, retain: !!retain }); } catch (e) { /* segue nos outros */ }
    });
  }
  function startClients() {
    if (clients.length || !hasMqtt()) return;
    BROKERS.forEach(function (url) {
      var c;
      try {
        c = window.mqtt.connect(url, { clientId: 'opdd' + rid(10), clean: true, reconnectPeriod: 3000, connectTimeout: 10000, keepalive: 30 });
      } catch (e) { return; }
      clients.push(c);
      c.on('connect', function () {
        Object.keys(rooms).forEach(function (code) { subscribeRoom(c, code); rooms[code].onBrokerUp(); });
        if (!connectedOnce) {
          connectedOnce = true;
          var w = connectWaiters; connectWaiters = [];
          w.forEach(function (f) { f(); });
        }
      });
      c.on('message', onMessage);
      c.on('error', function () { /* reconecta sozinho */ });
    });
  }
  function whenConnected() {
    return new Promise(function (res) {
      if (connectedOnce || !hasMqtt()) return res();
      connectWaiters.push(res);
      setTimeout(res, 12000);
    });
  }
  function subscribeRoom(c, code) {
    try { c.subscribe([NS + code + '/s', NS + code + '/o'], { qos: 0 }); } catch (e) { }
  }
  function onMessage(topic, buf) {
    if (!buf || !buf.length) return;                 // estado apagado
    var msg; try { msg = JSON.parse(String(buf)); } catch (e) { return; }
    if (!msg || !msg.m || markSeen(msg.m)) return;
    var code = topic.slice(NS.length).split('/')[0];
    var room = rooms[code]; if (!room) return;
    if (topic.slice(-2) === '/s') room.onState(msg); else room.onOps(msg);
  }

  // ---------- sala (uma partida) ----------
  var rooms = {};
  function Room(code) {
    var r = this;
    r.code = code; r.val = undefined; r.synced = false; r.owner = false;
    r.ver = null; r.seq = 0; r.pending = []; r.applied = []; r.appliedSet = {};
    r.local = []; r.listeners = []; r.waiters = []; r.notifyQueued = false; r.pubTimer = null;
    r.lastAcks = []; r.recent = [];   // para não perder jogadas se o organizador trocar de aparelho
    r.clearTimer = null;
    clients.forEach(function (c) { if (c.connected) subscribeRoom(c, code); });
    setInterval(function () { r.retry(); }, 1000);
  }
  Room.prototype.ready = function () {
    var r = this;
    if (r.synced || r.owner) return Promise.resolve();
    return new Promise(function (res) {
      r.waiters.push(res);
      whenConnected().then(function () { setTimeout(res, WAIT_MS); });
    });
  };
  Room.prototype.setSynced = function () {
    this.synced = true;
    var w = this.waiters; this.waiters = [];
    w.forEach(function (f) { f(); });
  };
  Room.prototype.notify = function () {
    var r = this;
    if (r.notifyQueued) return;
    r.notifyQueued = true;
    Promise.resolve().then(function () {
      r.notifyQueued = false;
      if (!r.synced && !r.owner) return;
      r.listeners.slice().forEach(function (l) {
        var v = getAt(r.val, l.rel), s = JSON.stringify(v === undefined ? null : v);
        if (s === l.last) return;
        l.last = s;
        try { l.cb(makeSnap(l.key, v)); } catch (e) { console.error(e); }
      });
    });
  };
  Room.prototype.reapplyLocal = function () {
    var r = this;
    r.local.forEach(function (x) {
      var parent = getAt(r.val, x.p.slice(0, -1));
      if (parent && typeof parent === 'object') parent[x.p[x.p.length - 1]] = clone(x.v);
    });
  };
  // jogada feita neste aparelho
  Room.prototype.write = function (ops) {
    var r = this;
    ops = ops.map(function (op) {
      var v = resolveTs(op.v);
      collectLocal(v, parts(op.p), r.local);
      return { k: op.k, p: op.p, v: v, u: op.u, max: op.max };
    });
    ops.forEach(function (op) { r.val = applyOp(r.val, op); });
    var wire = ops.map(function (op) { var o = {}; for (var k in op) if (op[k] !== undefined) o[k] = op[k]; o.v = stripLocal(op.v); return o; });
    var id = myId + '.' + rid(8);
    if (r.owner) {
      r.markApplied(id);
      r.schedulePublish();
    } else {
      var item = { id: id, ops: wire, sent: Date.now() };
      r.pending.push(item);
      publish(NS + r.code + '/o', { m: rid(14), id: id, from: myId, ops: wire }, false);
    }
    r.notify();
  };
  Room.prototype.markApplied = function (id) {
    this.applied.push(id); this.appliedSet[id] = 1;
    if (this.applied.length > 400) delete this.appliedSet[this.applied.shift()];
  };
  Room.prototype.retry = function () {
    var r = this, now = Date.now();
    if (r.owner) return;
    r.pending.forEach(function (it) {
      if (now - it.sent > RETRY_MS) {
        it.sent = now;
        publish(NS + r.code + '/o', { m: rid(14), id: it.id, from: myId, ops: it.ops }, false);
      }
    });
  };
  Room.prototype.onBrokerUp = function () {
    if (this.owner) this.publishNow();
    else this.pending.forEach(function (it) { it.sent = 0; });
  };
  // jogadas que chegaram dos celulares (só o organizador usa)
  Room.prototype.onOps = function (msg) {
    var r = this;
    if (!r.owner || !msg.id || !Array.isArray(msg.ops)) return;
    if (!r.appliedSet[msg.id]) {
      msg.ops.forEach(function (op) { r.val = applyOp(r.val, op); });
      r.markApplied(msg.id);
      r.reapplyLocal();
      r.notify();
    }
    r.schedulePublish();
  };
  // estado da partida que chegou do organizador
  Room.prototype.onState = function (msg) {
    var r = this;
    if (!msg.ver || !verGt(msg.ver, r.ver)) return;
    if (r.owner && msg.ver.o !== myId) r.owner = false;   // outro aparelho virou organizador
    if (r.owner) return;
    var ownerChanged = r.ver && r.ver.o !== msg.ver.o;
    r.ver = msg.ver;
    r.lastAcks = msg.acks || [];
    var acks = {}; r.lastAcks.forEach(function (id) { acks[id] = 1; });
    var now = Date.now();
    r.pending = r.pending.filter(function (it) {
      if (acks[it.id]) { it.acked = now; r.recent.push(it); return false; }
      return true;
    });
    r.recent = r.recent.filter(function (it) { return now - it.acked < 30000; });
    // organizador novo: reenvia o que o anterior confirmou há pouco e o novo talvez não tenha
    if (ownerChanged) {
      r.recent.forEach(function (it) {
        if (!acks[it.id]) { delete it.acked; it.sent = 0; r.pending.push(it); }
      });
      r.recent = r.recent.filter(function (it) { return it.acked; });
    }
    var v = clone(msg.val === null ? undefined : msg.val);
    r.pending.forEach(function (it) { it.ops.forEach(function (op) { v = applyOp(v, op); }); });
    r.val = v;
    r.reapplyLocal();
    r.setSynced();
    r.notify();
  };
  Room.prototype.schedulePublish = function () {
    var r = this;
    if (r.pubTimer) return;
    r.pubTimer = setTimeout(function () { r.pubTimer = null; r.publishNow(); }, 120);
  };
  Room.prototype.publishNow = function () {
    var r = this;
    if (!r.owner) return;
    r.seq++;
    r.ver = { c: r.ver ? r.ver.c : Date.now(), s: r.seq, o: myId };
    var val = r.val === undefined ? null : stripLocal(r.val);
    publish(NS + r.code + '/s', { m: rid(14), ver: r.ver, val: val, acks: r.applied.slice(-300) }, true);
    // partida encerrada: apaga o estado dos servidores depois de todos verem
    if (val && val.status === 'finished' && !r.clearTimer) {
      r.clearTimer = setTimeout(function () { publish(NS + r.code + '/s', '', true); }, 15000);
    }
  };
  Room.prototype.becomeHost = function () {
    var r = this;
    r.owner = true;
    r.ver = { c: Math.max(Date.now(), r.ver ? r.ver.c + 1 : 0), s: 0, o: myId };
    r.seq = 0;
    r.pending.forEach(function (it) { r.markApplied(it.id); });   // já estão no estado local
    r.lastAcks.forEach(function (id) { r.markApplied(id); });      // o que o anterior já tinha aplicado
    r.pending = [];
    r.setSynced();
    r.publishNow();
    r.notify();
  };
  function room(code) {
    if (!rooms[code]) { startClients(); rooms[code] = new Room(code); }
    return rooms[code];
  }

  // ---------- imitação do Firebase ----------
  function makeSnap(key, v) {
    var val = v === undefined ? null : v;
    return {
      key: key,
      val: function () { return val === null ? null : sorted(clone(val)); },
      exists: function () { return val !== null && val !== undefined; },
      forEach: function (fn) {
        if (!val || typeof val !== 'object') return false;
        var ks = Array.isArray(val) ? Object.keys(val) : Object.keys(val).sort();
        for (var i = 0; i < ks.length; i++) if (fn(makeSnap(ks[i], val[ks[i]])) === true) return true;
        return false;
      }
    };
  }
  function Ref(path) {
    this.path = parts(path).join('/');
    var ps = parts(path);
    this.key = ps.length ? ps[ps.length - 1] : null;
  }
  Ref.prototype._split = function () {
    var ps = parts(this.path);
    if (ps[0] !== 'games' || !ps[1]) throw new Error('Caminho não suportado: ' + this.path);
    return { room: room(ps[1]), rel: ps.slice(2) };
  };
  Ref.prototype.child = function (p) { return new Ref(this.path + '/' + p); };
  Ref.prototype.set = function (v) {
    var s = this._split();
    s.room.write([{ k: 'set', p: s.rel.join('/'), v: v === undefined ? null : v }]);
    return Promise.resolve();
  };
  Ref.prototype.update = function (obj) {
    var s = this._split();
    s.room.write([{ k: 'upd', p: s.rel.join('/'), v: obj || {} }]);
    return Promise.resolve();
  };
  Ref.prototype.remove = function () { return this.set(null); };
  // acrescenta no fim de uma lista sem apagar o que outro aparelho mandou ao mesmo tempo
  Ref.prototype.append = function (item, opts) {
    var s = this._split(); opts = opts || {};
    s.room.write([{ k: 'app', p: s.rel.join('/'), v: item, u: opts.unique, max: opts.max }]);
    return Promise.resolve();
  };
  Ref.prototype.push = function (v) {
    var ref = this.child(pushId());
    if (v !== undefined) ref.set(v);
    var p = Promise.resolve(ref);
    ref.then = p.then.bind(p); ref.catch = p.catch.bind(p);
    return ref;
  };
  Ref.prototype.once = function (ev, cb) {
    var self = this;
    var pr;
    if (self.path === '.info/connected') {
      pr = Promise.resolve(makeSnap('connected', anyUp()));
    } else {
      var s = self._split();
      pr = s.room.ready().then(function () { return makeSnap(self.key, getAt(s.room.val, s.rel)); });
    }
    if (typeof cb === 'function') pr.then(cb);
    return pr;
  };
  Ref.prototype.on = function (ev, cb) {
    if (this.path === '.info/connected') { cb(makeSnap('connected', anyUp())); return cb; }
    var s = this._split();
    var l = { key: this.key, rel: s.rel, cb: cb, last: undefined };
    s.room.listeners.push(l);
    s.room.ready().then(function () { s.room.notify(); });
    if (s.room.synced || s.room.owner) s.room.notify();
    return cb;
  };
  Ref.prototype.off = function (ev, cb) {
    var s = this._split(), rel = s.rel.join('/');
    s.room.listeners = s.room.listeners.filter(function (l) { return !(l.rel.join('/') === rel && (!cb || l.cb === cb)); });
  };

  var db = {
    ref: function (p) { return new Ref(p); },
    // este aparelho passa a guardar a partida (organizador)
    becomeHost: function (code) { room(String(code)).becomeHost(); },
    bridgeLoaded: function () { return hasMqtt(); },
    connected: anyUp
  };

  var database = function () { return db; };
  database.ServerValue = { TIMESTAMP: TIMESTAMP };
  window.firebase = {
    initializeApp: function () { return {}; },
    database: database,
    storage: function () { return {}; }
  };
  window.__ponte = { db: db, rooms: rooms, NS: NS, myId: function () { return myId; } };
})();
