import initSqlJs, { type SqlJsStatic } from 'sql.js';
// The Makers build embeds the WebAssembly binary in the Cloud Functions bundle.
import wasmBinary from 'sql.js/dist/sql-wasm.wasm';

export function loadSqlJs(): Promise<SqlJsStatic> {
  return initSqlJs({ wasmBinary });
}
