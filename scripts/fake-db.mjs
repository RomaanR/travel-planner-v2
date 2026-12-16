// A small in-memory stand-in for the Prisma client, enough for the entitlement and billing tests. It
// evaluates the where clauses the code builds, enforces primary keys, and serialises transactions on
// pg_advisory_xact_lock the way Postgres does (only if the code actually takes the lock).

const KEYS = { stripeEvent: "stripeEventId", tripCharge: "requestId" };
const DEFAULTS = {
  userProfile:  () => ({ isPremium: false, bonusCredits: 0, totalGenerations: 0, availableCredits: 5, stripeCustomerId: null, createdAt: new Date() }),
  costLog:      () => ({ userId: null, success: true, chargedTo: null, createdAt: new Date() }),
  subscription: () => ({ interval: null, cancelAtPeriodEnd: false, currentPeriodStart: null, currentPeriodEnd: null }),
  invoice:      () => ({ amountRefunded: 0 }),
  tripPass:     () => ({ amountRefunded: 0, revokedAt: null, revokedReason: null }),
  tripCharge:   () => ({ passId: null, createdAt: new Date(), committedAt: null, releasedAt: null }),
  stripeEvent:  () => ({}),
  dispute:      () => ({}),
};

const isFilter = (v) => v !== null && typeof v === "object" && !(v instanceof Date);

function matches(row, where = {}) {
  return Object.entries(where).every(([field, cond]) => {
    if (field === "OR") return cond.some((w) => matches(row, w));
    const value = row[field] ?? null;
    if (!isFilter(cond)) return value === cond;
    return Object.entries(cond).every(([op, x]) => {
      if (op === "in") return x.includes(value);
      if (op === "not") return value !== x;
      if (value === null) return false;
      if (op === "gt") return value > x;
      if (op === "gte") return value >= x;
      if (op === "lt") return value < x;
      throw new Error(`fake db: unsupported filter ${op}`);
    });
  });
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

export function fakeDb(seed = {}) {
  const tables = {};
  const raw = [];
  const writes = [];
  let serial = 0;

  const model = (name) => {
    const rows = (tables[name] = []);
    const key = KEYS[name] ?? "id";
    const insert = (data) => {
      const row = { ...DEFAULTS[name](), ...data };
      row[key] ??= `${name}_${++serial}`;
      if (rows.some((r) => r[key] === row[key])) {
        throw Object.assign(new Error(`Unique constraint failed on ${key}`), { code: "P2002", meta: { target: [key] } });
      }
      rows.push(row);
      return row;
    };
    for (const data of seed[name] ?? []) insert(data);

    const find = ({ where, orderBy, skip = 0 } = {}) => {
      const found = rows.filter((r) => matches(r, where));
      if (orderBy) {
        const [[field, direction]] = Object.entries(orderBy);
        found.sort((a, b) => (a[field] - b[field]) * (direction === "asc" ? 1 : -1));
      }
      return found.slice(skip);
    };
    const patch = (row, data) => {
      for (const [field, value] of Object.entries(data)) {
        row[field] = value?.increment !== undefined ? row[field] + value.increment : value;
      }
      return row;
    };
    const read = async (fn) => { await tick(); return fn(); };
    const write = async (op, args, fn) => { await tick(); writes.push([name, op, args]); return fn(); };

    return {
      findUnique: (args) => read(() => ({ ...(find(args)[0] ?? null) }) ).then((r) => (Object.keys(r).length ? r : null)),
      findFirst:  (args) => read(() => (find(args)[0] ? { ...find(args)[0] } : null)),
      findMany:   (args) => read(() => find(args).map((r) => ({ ...r }))),
      count:      (args) => read(() => find(args).length),
      create:     (args) => write("create", args, () => ({ ...insert(args.data) })),
      update:     (args) => write("update", args, () => {
        const row = find(args)[0];
        if (!row) throw Object.assign(new Error("Record not found"), { code: "P2025" });
        return { ...patch(row, args.data) };
      }),
      updateMany: (args) => write("updateMany", args, () => {
        const found = find(args);
        for (const row of found) patch(row, args.data);
        return { count: found.length };
      }),
      upsert:     (args) => write("upsert", args, () => {
        const row = find(args)[0];
        return { ...(row ? patch(row, args.update) : insert(args.create)) };
      }),
    };
  };

  const db = { tables, raw, writes };
  for (const name of Object.keys(DEFAULTS)) db[name] = model(name);

  const locks = new Map(); // key -> promise of the current holder
  db.$transaction = async (run) => {
    const release = [];
    const tx = Object.create(db);
    tx.$executeRaw = async (strings, ...values) => {
      raw.push(strings.join("?"));
      if (!strings.join("").includes("pg_advisory_xact_lock")) return 0;
      const key = values[0];
      const before = locks.get(key) ?? Promise.resolve();
      let done;
      locks.set(key, new Promise((resolve) => { done = resolve; }));
      release.push(done);
      await before;
      return 0;
    };
    try {
      return await run(tx);
    } finally {
      release.forEach((done) => done());
    }
  };
  return db;
}
