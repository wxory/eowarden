// Minimal typings for the parts of sql.js used by the Makers KV storage adapter.
declare module 'sql.js' {
  export type SqlValue = number | string | Uint8Array | null;

  export interface SqlStatement {
    bind(values?: SqlValue[]): boolean;
    step(): boolean;
    getAsObject(): Record<string, SqlValue>;
    free(): boolean;
  }

  export interface SqlDatabase {
    run(sql: string, params?: SqlValue[]): SqlDatabase;
    exec(sql: string, params?: SqlValue[]): { columns: string[]; values: SqlValue[][] }[];
    prepare(sql: string): SqlStatement;
    getRowsModified(): number;
    export(): Uint8Array;
    close(): void;
  }

  export interface SqlJsStatic {
    Database: new (data?: ArrayLike<number> | Uint8Array | null) => SqlDatabase;
  }

  export interface SqlJsConfig {
    wasmBinary?: ArrayBuffer | Uint8Array;
    locateFile?: (file: string) => string;
  }

  export default function initSqlJs(config?: SqlJsConfig): Promise<SqlJsStatic>;
}

declare module '*.wasm' {
  const bytes: Uint8Array;
  export default bytes;
}
