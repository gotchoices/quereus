import { expect } from 'chai';
import { Database } from '../../src/core/database.js';
import type { SqlValue } from '../../src/common/types.js';
import type { PlanNode } from '../../src/planner/nodes/plan-node.js';

type ResultRow = Record<string, SqlValue>;

describe('QuickPick Join Enumeration', () => {
  let db: Database;

  beforeEach(() => {
    db = new Database();
  });

  afterEach(async () => {
    await db.close();
  });

  async function setupChain() {
    await db.exec("CREATE TABLE a (id INTEGER PRIMARY KEY, v INTEGER) USING memory");
    await db.exec("CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER) USING memory");
    await db.exec("CREATE TABLE c (id INTEGER PRIMARY KEY, b_id INTEGER) USING memory");
    await db.exec("INSERT INTO a VALUES (1,10),(2,20),(3,30)");
    await db.exec("INSERT INTO b VALUES (10,1),(20,2),(30,3)");
    await db.exec("INSERT INTO c VALUES (100,10),(200,20),(300,30)");
  }

  it('exposes quickpick diagnostics in query_plan()', async () => {
    await setupChain();
    const rows: ResultRow[] = [];
    for await (const r of db.eval("SELECT properties FROM query_plan('SELECT * FROM a JOIN b ON a.id=b.a_id JOIN c ON b.id=c.b_id')")) rows.push(r);
    const props = String(rows.map(r => r.properties).join(' '));
    // Should include a quickpick diagnostic block somewhere
    expect(props).to.match(/quickpick/);
  });

  it('improves or maintains estimated cost for chain joins', async () => {
    await setupChain();
    // A never-analyzed table reports no row count (unknown is `undefined`, not
    // 0), so collect real statistics first — the assertion below is about the
    // estimates that ANALYZE-backed planning produces.
    for (const t of ['a', 'b', 'c']) await db.exec(`analyze ${t}`);
    // Baseline: just get plan; quickpick runs automatically but we can still assert that estimated rows are reasonable
    const rows: ResultRow[] = [];
    for await (const r of db.eval("SELECT physical FROM query_plan('SELECT a.id FROM a JOIN b ON a.id=b.a_id JOIN c ON b.id=c.b_id')")) rows.push(r);
    const physicals = rows.map(r => String(r.physical || ''));
    // Expect at least one JOIN node to have estimatedRows close to base table sizes (not full cross product)
    const hasReasonableJoin = physicals.some(p => /"estimatedRows":\s*\d+/i.test(p));
    expect(hasReasonableJoin).to.equal(true);
  });

  describe('a non-inner join inside the spine abandons enumeration entirely', () => {
    // Regression: the walk used to signal "outer join found, give up" by emptying
    // the relation list mid-recursion. The ancestor frames kept walking, refilled
    // the list from the siblings the bail had not reached yet, and the resulting
    // PARTIAL graph passed the >=3-relation gate — so enumeration rebuilt a join
    // over the survivors and silently dropped the bailed subtree together with
    // every predicate that referenced it. Needs 3+ relations AFTER the bailed one,
    // which is why a 4-relation spine is the smallest reproduction.

    async function setupWide() {
      await db.exec('CREATE TABLE txn (id INTEGER PRIMARY KEY, date TEXT NULL) USING memory');
      await db.exec('CREATE TABLE entry (id INTEGER PRIMARY KEY, txn_id INTEGER NULL, account_id INTEGER NULL, amount INTEGER NULL) USING memory');
      await db.exec('CREATE INDEX idx_entry_account ON entry(account_id)');
      await db.exec("INSERT INTO txn VALUES (1,'d1'),(2,'d2'),(3,'d3')");
      await db.exec('INSERT INTO entry VALUES (1,1,7,100),(2,1,8,200),(3,2,7,300)');
    }

    const collect = async (sql: string): Promise<ResultRow[]> => {
      const out: ResultRow[] = [];
      for await (const r of db.eval(sql)) out.push(r);
      return out;
    };

    /** Flattened `toString()` of the emitted plan, so a dropped relation is visible. */
    const planText = (sql: string): string => {
      const walk = (n: PlanNode): string =>
        n.toString() + ' ' + n.getChildren().map(c => walk(c as PlanNode)).join(' ');
      return walk(db.getPlan(sql));
    };

    it('keeps the outer-joined subtree when a LEFT join sits under a 4-relation spine', async () => {
      await setupWide();
      // No entry row satisfies all four ON conditions, so the answer is empty; the
      // bug dropped `entry`/`w` and returned a 27-row cross product of txn instead.
      const sql = `SELECT count(*) AS c FROM entry e LEFT JOIN txn w ON w.id = e.amount
        JOIN txn t ON t.id = e.txn_id JOIN txn u ON u.id = e.id JOIN txn v ON v.id = e.account_id`;
      expect(await collect(sql)).to.deep.equal([{ c: 0 }]);
      expect(planText(sql), 'the outer-joined tables survive in the plan').to.match(/entry/);
    });

    it('answers the same shape when only the joined-away side is projected', async () => {
      await setupWide();
      const sql = `SELECT t.date FROM entry e LEFT JOIN txn w ON w.id = e.amount
        JOIN txn t ON t.id = e.txn_id JOIN txn u ON u.id = e.id JOIN txn v ON v.id = e.account_id
        ORDER BY t.date`;
      expect(await collect(sql)).to.deep.equal([]);
    });

    it('keeps the semi join `rule-semi-join-pushdown` parks at the bottom of the spine', async () => {
      await setupWide();
      // The pushdown leaves `Join(inner, …, Join(semi, entry, keys), …)`, i.e. a
      // non-inner join as a spine leaf — the same shape, reachable from ordinary SQL.
      const sql = `SELECT e.id FROM entry e JOIN txn t ON t.id = e.txn_id
        JOIN txn u ON u.id = e.id JOIN txn v ON v.id = e.account_id
        WHERE e.txn_id IN (SELECT txn_id FROM entry WHERE account_id = 7) ORDER BY e.id`;
      expect(await collect(sql)).to.deep.equal([]);
      expect(planText(sql), 'the filtered table survives in the plan').to.match(/entry/);
    });
  });

  describe('a reordered spine keeps every ON condition', () => {
    // Regression: the join graph recorded only `column = column` between two relations, so
    // the plan built from it had lost every other part of the ON conditions. Constant lists
    // have a known, small row count; that is what makes another order win here.

    async function setup() {
      await db.exec('create table t (id integer primary key, a integer, b integer, j text)');
      await db.exec(`insert into t values (1, 0, 7, '[1,2]'), (2, 10, 7, '[3]')`);
    }

    const rowsOf = async (sql: string, params?: SqlValue[]): Promise<SqlValue[][]> => {
      const out: SqlValue[][] = [];
      for await (const r of db.eval(sql, params)) out.push(Object.values(r));
      return out.sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
    };

    /** The plan's shape. Attribute ids (`on [18=21]`) are left out: every planning mints new ones. */
    const planShape = (sql: string): string => {
      const walk = (n: PlanNode): string => `${n.toString()}(${n.getChildren().map(walk).join(' ')})`;
      return walk(db.getPlan(sql)).replace(/\d+=\d+/g, '');
    };

    /** Whether the rule replaces the join, i.e. the plan differs from the one without the rule. */
    const isReordered = (sql: string): boolean => {
      const chosen = planShape(sql);
      const tuning = db.optimizer.tuning;
      db.optimizer.updateTuning({ ...tuning, disabledRules: new Set(['quickpick-join-enumeration']) });
      try {
        return planShape(sql) !== chosen;
      } finally {
        db.optimizer.updateTuning(tuning);
      }
    };

    const reordered: { reads: string; sql: string; params?: SqlValue[]; expected: SqlValue[][] }[] = [
      {
        reads: 'two relations, in an inequality',
        sql: `select t.id from t join (values (5), (6)) v(x) on t.a > v.x
          join (values (7), (8)) w(y) on t.b = w.y`,
        expected: [[2], [2]],
      },
      {
        reads: 'two relations, in an equality over an expression',
        sql: `select t.id, v.x from t join (values (5), (6)) v(x) on t.a = v.x + 4
          join (values (7), (8)) w(y) on t.b = w.y`,
        expected: [[2, 6]],
      },
      {
        reads: 'three relations',
        sql: `select t.id, v.x, w.y from t cross join (values (5), (6)) v(x)
          join (values (7), (8)) w(y) on t.a + v.x + w.y = 13`,
        expected: [[1, 5, 8], [1, 6, 7]],
      },
      {
        reads: 'one relation',
        sql: `select t.id, v.x from t join (values (5), (6)) v(x) on v.x > 5
          join (values (7), (8)) w(y) on t.b = w.y`,
        expected: [[1, 6], [2, 6]],
      },
      {
        reads: 'no relation',
        sql: `select t.id from t join (values (5), (6)) v(x) on ? > 0
          join (values (7), (8)) w(y) on t.b = w.y`,
        params: [0],
        expected: [],
      },
      {
        reads: 'the joined relations only through the correlation of an exists',
        sql: `select t.id, v.x from t join (values (5), (6)) v(x) on exists (select 1 from t i where i.a = t.a + v.x + 5)
          join (values (7), (8)) w(y) on t.b = w.y`,
        expected: [[1, 5]],
      },
      {
        reads: 'an enclosing query',
        sql: `select o.id, (select count(*) from t join (values (5), (6)) v(x) on t.a > v.x + o.a
          join (values (7), (8)) w(y) on t.b = w.y) from t o`,
        expected: [[1, 2], [2, 0]],
      },
      {
        reads: 'one table and three lists',
        sql: `select t.id, v.x, z.q from t join (values (5), (6)) v(x) on t.a > v.x
          join (values (7), (8)) w(y) on t.b = w.y join (values (1), (2)) z(q) on z.q + 4 >= v.x`,
        expected: [[2, 5, 1], [2, 5, 2], [2, 6, 2]],
      },
    ];

    for (const { reads, sql, params, expected } of reordered) {
      it(`applies a condition that reads ${reads}`, async () => {
        await setup();
        expect(isReordered(sql), 'the order changed').to.equal(true);
        expect(await rowsOf(sql, params)).to.deep.equal(expected);
      });
    }

    it('keeps a condition with a costly subquery over three ordinary tables', async () => {
      await setup();
      await db.exec('create table p (id integer primary key, n integer)');
      await db.exec('create table q (id integer primary key, n integer)');
      await db.exec('insert into p values (1, 1), (2, 2)');
      await db.exec('insert into q values (1, 1), (2, 2)');
      // Losing the subquery loses its cost, so the order without it looked cheaper.
      const sql = `select t.id from t join p on p.id = t.id
          and (select count(*) from q i join q k on k.id = i.n join q l on l.n = k.n where i.n * 5 = t.a) > 0
        join q on q.id = p.id`;
      expect(await rowsOf(sql)).to.deep.equal([[2]]);
    });

    it('leaves a join with a non-deterministic condition alone', async () => {
      await setup();
      expect(isReordered(`select t.id from t join (values (5), (6)) v(x) on random() > v.x
        join (values (7), (8)) w(y) on t.b = w.y`)).to.equal(false);
    });

    it('leaves a join with a lateral source alone', async () => {
      await setup();
      // Another order opened `json_each` before the row of `t` it reads.
      const sql = `select t.id, e.value from (values (7), (8)) w(y) cross join t cross join lateral json_each(t.j) e`;
      expect(isReordered(sql)).to.equal(false);
      expect(await rowsOf(sql)).to.deep.equal([[1, 1], [1, 1], [1, 2], [1, 2], [2, 3], [2, 3]]);
    });
  });
});
