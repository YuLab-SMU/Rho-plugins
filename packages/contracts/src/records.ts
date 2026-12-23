// The service binds a project and an owner. A plugin never receives a
// database connection, another owner's records, or control of disk durability.
export interface RecordKey { kind: string; id: string }
export interface RecordChange extends RecordKey {
  expected: number | null;
  parent?: string;
  body: unknown | null;
}
export interface StoredRecord extends RecordKey {
  parent?: string;
  version: number;
  body: unknown;
}
export interface StoreCommit {
  changes: RecordChange[];
  events?: { type: string; subject: string; principal?: string }[];
  receipt?: { changeId: string; digest: string; result: unknown };
}
export type StoreResult =
  | { state: 'committed'; version: number; cursor: number }
  | { state: 'stale'; records: RecordKey[] }
  | { state: 'repeated'; result: unknown }
  | { state: 'conflict'; changeId: string };
export interface ProjectRecords {
  read(kind: string, id: string): StoredRecord | null;
  list(kind: string, parent?: string): StoredRecord[];
  commit(batch: StoreCommit): Promise<StoreResult>;
}
