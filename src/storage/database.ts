import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import { schema } from './schema.js';

const SCHEMA_VERSION = 1;

export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      this.write(() => {
        const version = this.one<{ user_version: number }>('PRAGMA user_version')?.user_version;
        if (version === 0) {
          this.db.exec(schema);
          this.db.exec('PRAGMA user_version=' + SCHEMA_VERSION);
        } else if (version !== SCHEMA_VERSION) {
          throw new Error('数据库版本与当前服务不兼容');
        }
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  one<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }

  all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...args) as T[];
  }

  run(sql: string, ...args: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...args).changes);
  }

  read<T>(fn: () => T): T {
    return this.transaction('BEGIN', fn);
  }

  write<T>(fn: () => T): T {
    return this.transaction('BEGIN IMMEDIATE', fn);
  }

  private transaction<T>(begin: string, fn: () => T): T {
    this.db.exec(begin);
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
