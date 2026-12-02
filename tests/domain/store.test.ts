import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../../src/storage/database.js';
import { receive } from '../../src/storage/receipts.js';
import { Problem } from '../../src/domain.js';

test('请求回执与业务写入共用事务，失败后同一凭据可重新办理', t => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.run('CREATE TABLE work(id INTEGER PRIMARY KEY, title TEXT)');
  const actor = { id: 'test-office', role: 'dispatcher' } as const;
  const input = { qty: 2, ref: 'sample' };
  assert.throws(() => store.write(() => receive(store, actor, 'r-1', '/work', input, 1, () => {
    assert.equal(store.run("INSERT INTO work VALUES (1,'半途失败')"), 1);
    throw new Error('写入中断');
  })), /写入中断/);
  assert.deepEqual(store.all('SELECT * FROM work'), []);
  assert.deepEqual(store.all('SELECT * FROM request_receipts'), []);
  const done = store.write(() => receive(store, actor, 'r-1', '/work', input, 2, () => {
    const changes = store.run("INSERT INTO work VALUES (1,'办结')");
    return { status: 201, body: { changes } };
  }));
  assert.deepEqual(done, { status: 201, body: { changes: 1 }, replayed: false });
  const repeat = store.write(() => receive(store, actor, 'r-1', '/work', { ref: 'sample', qty: 2 }, 3, () => {
    assert.fail('已完成的操作不可再次办理');
  }));
  assert.deepEqual(repeat, { ...done, replayed: true });
  assert.throws(() => store.write(() => receive(store, actor, 'r-1', '/other', input, 4, () => {
    assert.fail('异路由复用凭据应在办理前被拒绝');
  })), error => error instanceof Problem && error.code === 'idempotency_mismatch');
  assert.equal(store.all('SELECT * FROM work').length, 1);
});

test('独立连接可读到旧快照，提交后新连接接续业务', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rail-store-'));
  const path = join(directory, 'rail.sqlite');
  const driver = new Store(path);
  const watcher = new Store(path);
  t.after(() => {
    driver.close();
    watcher.close();
    rmSync(directory, { recursive: true, force: true });
  });
  driver.run('CREATE TABLE sample(value INTEGER PRIMARY KEY)');
  watcher.read(() => {
    assert.equal(watcher.all('SELECT * FROM sample').length, 0);
    driver.write(() => {
      assert.equal(driver.run('INSERT INTO sample VALUES(5)'), 1);
      assert.equal(watcher.all('SELECT * FROM sample').length, 0);
    });
    assert.equal(watcher.all('SELECT * FROM sample').length, 0);
  });
  assert.equal(watcher.one<{ value: number }>('SELECT * FROM sample')?.value, 5);
  const reopened = new Store(path);
  try {
    assert.equal(reopened.one<{ value: number }>('SELECT * FROM sample')?.value, 5);
    assert.equal(reopened.one<{ user_version: number }>('PRAGMA user_version')?.user_version, 1);
  } finally {
    reopened.close();
  }
});

test('拒绝打开未知数据库版本，原有记录保留', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rail-version-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'rail.sqlite');
  const conn = new DatabaseSync(path);
  conn.exec('PRAGMA user_version=99; CREATE TABLE sample(value INTEGER); INSERT INTO sample VALUES(93)');
  conn.close();
  assert.throws(() => new Store(path), /版本与当前服务不兼容/);
  const inspect = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(inspect.prepare('PRAGMA user_version').get()?.user_version, 99);
    assert.equal(inspect.prepare('SELECT * FROM sample').get()?.value, 93);
  } finally {
    inspect.close();
  }
});
